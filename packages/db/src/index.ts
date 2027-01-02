import { chromeStore } from "./chrome-profiles"
export type {
  ChromeBinding,
  ChromeProfile,
  ChromeOperation,
} from "./chrome-profiles"
import { Database } from "bun:sqlite"
import { lstatSync, mkdirSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  sum,
} from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { assertLocalBackup } from "./fleet-inventory"
import { hostingStore } from "./hosting"
import { applyMigrations } from "./migrate"
import { placementStore } from "./placement"
import { scalingJournal } from "./scaling"
import {
  agentQuestions,
  appSettings,
  builtinPersonaScopes,
  catalogDirItems,
  catalogDirs,
  chatRendererFiles,
  councilMembers,
  councils,
  cronJobs,
  cronNotices,
  dashboardLayouts,
  delegationWatches,
  desktops,
  improvements,
  installedPlugins,
  invites,
  mediaAlbums,
  mediaItems,
  pendingSkills,
  personas,
  pluginSettings,
  projects,
  providerOauthAccounts,
  sandboxProfiles,
  sandboxThreads,
  sessions,
  teamKeys,
  threadDeletions,
  threadDirAssignments,
  threadDirs,
  threadDrafts,
  threadForks,
  threadModels,
  threadPersonas,
  threadQueue,
  threadRelayGrants,
  threadScreenOutcomes,
  threadScreens,
  chromeProfiles,
  chromeBindings,
  chromeOperations,
  threadTitles,
  threadVikingProjects,
  usageEvents,
  userKeys,
  userPasskeys,
  userQuotas,
  userRecoveryCodes,
  users,
  userTotp,
  vikingProjectMembers,
  vikingProjects,
  vikingProvider,
  watchdogFindings,
  workspaceMedia,
} from "./schema"
import { siteStore } from "./sites"
import { objectStore } from "./worker-objects"
import { workerStore } from "./workers"

export { openDesktopInspection } from "./desktop-inspection"
export { assertLocalBackupFile } from "./fleet-inventory"
export type { DomainClaim, DomainStatus } from "./hosting"
export {
  type DesktopMove,
  type DesktopMoveReceipt,
  PlacementError,
  type PlacementRequest,
} from "./placement"
export type { TeamDesktopStorage } from "./schema"
export { SiteEventConflict, type SiteRoomScope } from "./site-live"
export type { SiteBuild, SiteRecord } from "./sites"
export { siteDigest, siteLimits } from "./sites"
export { WorkerStorageCapacity } from "./worker-capacity"
export type {
  ObjectDelivery,
  ObjectReceipt,
  ObjectScope,
  ObjectSnapshot,
} from "./worker-objects"
export { RoomEventConflict, RoomLogCapacity } from "./worker-objects"
export { pauseWorkerSnapshot } from "./workers"

export type Role = "admin" | "user"

export type User = {
  id: string
  email: string
  passwordHash: string
  role: Role
  createdAt: number
  mustChangePassword: boolean
  disabled: boolean
  // Marketplace API key (obm_…) for paid plugin installs and publish
  // identity; null/undefined falls back to the instance-wide marketplace key.
  marketplaceApiKey?: string | null
}

export type UsageKind = "chat" | "small" | "embed" | "vlm"

export type UsageEvent = {
  userId: string
  createdAt: number
  kind: UsageKind
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export type UsageGroup = {
  userId: string
  email: string | null
  kind: string
  day: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  calls: number
}

export type PublicUserRow = {
  id: string
  email: string
  role: Role
  createdAt: number
  mustChangePassword: boolean
  disabled: boolean
  lastActiveAt: number | null
}

export type InviteRow = {
  code: string
  email: string | null
  createdAt: number
  usedAt: number | null
}

export type Session = {
  id: string
  userId: string
  tokenHash: string
  expiresAt: number
}

export type UserTotp = {
  userId: string
  secret: string
  confirmedAt: number | null
  lastUsedStep: number
  createdAt: number
}

export type UserPasskey = {
  id: string
  userId: string
  name: string
  publicKey: string
  counter: number
  transports: string[]
  backedUp: boolean
  createdAt: number
  lastUsedAt: number | null
}

export type ImageProvider = {
  provider: string
  accountId: string
  apiKey: string
  model: string
}

export type VideoProvider = {
  provider: string
  accountId: string
  apiKey: string
  model: string
}

export type Model3dProvider = {
  provider: string
  accountId: string
  apiKey: string
  model: string
}

export type System1Provider = {
  provider: string
  endpoint: string
  apiKey: string
  gatewayToken: string
  model: string
  accountId: string
  gatewayId: string
  slug: string
}

export type VoiceConfig = {
  sttProvider: string
  sttAccountId: string
  sttApiKey: string
  sttModel: string
  ttsProvider: string
  ttsAccountId: string
  ttsApiKey: string
  ttsModel: string
  ttsVoice: string
  // Playback language and the legacy default for transcription.
  language: string
  sttLanguage?: string
}

export type WatchdogConfig = {
  enabled: boolean
  stopOnHigh: boolean
  provider: string
  accountId: string
  apiKey: string
  model: string
  baseUrl: string
}

export type WatchdogSeverity = "info" | "low" | "medium" | "high"

export type WatchdogFindingStatus = "new" | "reviewed" | "dismissed"

export type WatchdogFinding = {
  id: string
  userId: string
  sessionId: string | null
  source: "prompt" | "response" | "tool_input" | "tool_output"
  category:
    | "prompt_injection"
    | "secret_exfiltration"
    | "dangerous_command"
    | "credential_access"
    | "malicious_content"
    | "other"
  severity: WatchdogSeverity
  title: string
  detail: string
  fingerprint: string
  hits: number
  status: WatchdogFindingStatus
  verdict: string | null
  action: "none" | "alerted" | "stopped"
  createdAt: number
  lastSeenAt: number
}

export type VikingVlmSource = "custom" | "opencode"

export type VikingEmbedProvider =
  | "cloudflare-workers-ai"
  | "openai"
  | "voyage"
  | "cohere"
  | "jina"
  | "gemini"
  | "dashscope"
  | "minimax"
  | "volcengine"
  | "ollama"
  | "litellm"
  | "local"
  | "custom-openai-compatible"

const VIKING_EMBED_PROVIDERS: readonly VikingEmbedProvider[] = [
  "cloudflare-workers-ai",
  "openai",
  "voyage",
  "cohere",
  "jina",
  "gemini",
  "dashscope",
  "minimax",
  "volcengine",
  "ollama",
  "litellm",
  "local",
  "custom-openai-compatible",
]

export function inferVikingEmbedProvider(
  baseURL: string,
  embedModel = "",
): VikingEmbedProvider {
  const value = baseURL.trim()
  if (!value && embedModel === "bge-small-zh-v1.5-f16") return "local"
  let host = ""
  try {
    host = new URL(value).hostname.toLowerCase()
  } catch {
    return "custom-openai-compatible"
  }
  if (host === "api.cloudflare.com") return "cloudflare-workers-ai"
  if (host === "api.openai.com") return "openai"
  if (host === "api.voyageai.com") return "voyage"
  if (host === "api.cohere.com") return "cohere"
  if (host === "api.jina.ai") return "jina"
  if (host === "generativelanguage.googleapis.com") return "gemini"
  if (host === "dashscope.aliyuncs.com") return "dashscope"
  if (host.startsWith("api.minimax.")) return "minimax"
  if (host === "ark.cn-beijing.volces.com") return "volcengine"
  if (value.includes(":11434")) return "ollama"
  return "custom-openai-compatible"
}

function normalizeVikingEmbedProvider(
  provider: string | null | undefined,
  baseURL: string,
  embedModel: string,
): VikingEmbedProvider {
  return VIKING_EMBED_PROVIDERS.includes(provider as VikingEmbedProvider)
    ? (provider as VikingEmbedProvider)
    : inferVikingEmbedProvider(baseURL, embedModel)
}

export function cloudflareAccountIdFromBaseURL(baseURL: string): string {
  try {
    return new URL(baseURL).pathname.match(/\/accounts\/([^/]+)/)?.[1] ?? ""
  } catch {
    return ""
  }
}

export type VikingProvider = {
  baseURL: string
  apiKey: string
  embedProvider: VikingEmbedProvider
  embedAccountId: string
  embedModel: string
  embedDimension: number
  vlmModel: string
  // Where the VLM comes from: the embedding provider's OpenAI-compatible
  // endpoint ("custom") or a model connected in the desktop's OpenCode
  // ("opencode", vlmProvider is the OpenCode provider id and vlmModel its
  // model id).
  vlmSource: VikingVlmSource
  vlmProvider: string
}

export type UserKey = {
  userId: string
  slug: string
  apiKey: string
  accountId: string
  gatewayId: string
  gatewayToken: string
  gatewaySlug: string
  baseUrl: string
  updatedAt: number
}

export type TeamKey = {
  slug: string
  apiKey: string
  accountId: string
  gatewayId: string
  gatewayToken: string
  gatewaySlug: string
  baseUrl: string
  updatedAt: number
}

export type UserQuota = {
  userId: string
  weeklyTokens: number | null
  updatedAt: number
}

function validHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

const VIKING_CUSTOM_VLM_PROVIDERS: readonly VikingEmbedProvider[] = [
  "cloudflare-workers-ai",
  "openai",
  "ollama",
  "litellm",
  "custom-openai-compatible",
]

export function vikingProviderReady(
  value: VikingProvider | null,
): value is VikingProvider {
  if (!value) return false
  const baseURL = value.baseURL.trim()
  const apiKey = value.apiKey.trim()
  const embedReady = (() => {
    switch (value.embedProvider) {
      case "local":
        return true
      case "ollama":
        return validHttpUrl(baseURL)
      case "litellm":
        return baseURL === "" || validHttpUrl(baseURL)
      case "cloudflare-workers-ai":
        return (
          value.embedAccountId.trim() !== "" &&
          apiKey !== "" &&
          (baseURL === "" || validHttpUrl(baseURL))
        )
      case "custom-openai-compatible":
        return validHttpUrl(baseURL)
      case "openai":
        // Base optional: an empty URL falls back to the public OpenAI
        // endpoint at resolve time.
        return apiKey !== "" && (baseURL === "" || validHttpUrl(baseURL))
      default:
        return apiKey !== "" && (baseURL === "" || validHttpUrl(baseURL))
    }
  })()
  if (!embedReady) return false
  const vlmReady =
    value.vlmSource === "opencode"
      ? value.vlmProvider.trim() !== "" && value.vlmModel.trim() !== ""
      : value.vlmModel.trim() !== "" &&
        VIKING_CUSTOM_VLM_PROVIDERS.includes(value.embedProvider) &&
        // Cloudflare derives its base from the account id; OpenAI falls
        // back to its public endpoint when no override is stored.
        (value.embedProvider === "cloudflare-workers-ai" ||
          value.embedProvider === "openai" ||
          validHttpUrl(baseURL))
  return (
    value.embedModel.trim() !== "" &&
    vlmReady &&
    Number.isInteger(value.embedDimension) &&
    value.embedDimension > 0
  )
}

export type Desktop = {
  userId: string
  llmToken: string
  opencodePassword: string
  vikingKey: string
  selectedProvider: string | null
  selectedModel: string | null
  thinkingEffort: string | null
  lastActiveAt: number
  memoryMb: number | null
  diskGb: number | null
  cpuCores: number | null
  agentStepCap: number | null
}

// Per-user desktop resource limits (Admin page). RAM caps the opencode
// container live via docker update; CPU caps its cores the same way (null =
// the 2-core default, host core count = takes every core the host has);
// positive disk values override desktop_disk_max_gb for the active disk policy.
export const MEMORY_MIN_MB = 512
export const MEMORY_MAX_MB = 65_536
export const DISK_MAX_GB = 100_000
export const CPU_MIN_CORES = 0.5
// Nonsense guard only — the real upper bound is the host's core count,
// validated live where the host is known.
export const CPU_MAX_CORES = 4096

export function validCpuCores(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= CPU_MIN_CORES &&
    value <= CPU_MAX_CORES
  )
}

export function validMemoryMb(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MEMORY_MIN_MB &&
    value <= MEMORY_MAX_MB
  )
}

export const DEFAULT_AGENT_STEP_CAP = 512
export const AGENT_STEP_CAP_MIN = 1
export const AGENT_STEP_CAP_MAX = 100_000

export function validAgentStepCap(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= AGENT_STEP_CAP_MIN &&
    value <= AGENT_STEP_CAP_MAX
  )
}

export function validDiskGb(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= DISK_MAX_GB
  )
}

export type ImprovementKind = "bug" | "friction" | "feature"
export type ImprovementStatus = "open" | "done" | "wontfix"
export type ImprovementSurface =
  | "chat"
  | "desktop"
  | "nav"
  | "cron"
  | "persona"
  | "config"
  | "other"

export type ImprovementRoute = "github" | "marketplace"

export type Improvement = {
  id: string
  userId: string
  sessionId: string | null
  kind: ImprovementKind
  surface: ImprovementSurface
  title: string
  detail: string
  fingerprint: string
  hits: number
  status: ImprovementStatus
  note: string | null
  createdAt: number
  lastSeenAt: number
  resolvedAt: number | null
  // Plugin slug the report references (null = open-bot itself) and where the
  // report was routed externally: a GitHub issue (externalId = issue number)
  // or a marketplace listing comment (externalId = comment id).
  plugin: string | null
  routedTo: ImprovementRoute | null
  issueUrl: string | null
  externalId: string | null
}

export type ImprovementRow = Improvement & { email: string | null }

export type Persona = {
  id: string
  userId: string
  name: string
  instruction: string
  // Optional skill allowlist (null = all skills). skillsExtra extends the
  // base list of a plugin-owned persona without touching the base. mcp /
  // mcpExtra are the same model for MCP server names (null = all servers).
  // The none flags block every skill / server outright — the only way to do
  // that on a locked base (plugin or built-in persona).
  skills: string[] | null
  skillsExtra: string[] | null
  skillsNone: boolean
  mcp: string[] | null
  mcpExtra: string[] | null
  mcpNone: boolean
  createdAt: number
}

// User-added extensions to a built-in persona's locked base scope (desktop
// seed skills / non-plugin MCP servers). Built-ins are code constants, so
// only the extras and the block-all flags are stored.
export type BuiltinPersonaScope = {
  userId: string
  personaId: string
  skillsExtra: string[] | null
  skillsNone: boolean
  mcpExtra: string[] | null
  mcpNone: boolean
}

// Persona skill lists are stored as JSON TEXT columns (nullable). A stored
// value that is not a string array reads back as null (all skills).
function toJsonList(value: string[] | null | undefined): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value)
}

type PersonaRow = typeof personas.$inferSelect

function mapPersona(row: PersonaRow): Persona {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    instruction: row.instruction,
    skills: fromJsonList(row.skills),
    skillsExtra: fromJsonList(row.skillsExtra),
    skillsNone: Boolean(row.skillsNone),
    mcp: fromJsonList(row.mcp),
    mcpExtra: fromJsonList(row.mcpExtra),
    mcpNone: Boolean(row.mcpNone),
    createdAt: row.createdAt,
  }
}

function fromJsonList(value: string | null | undefined): string[] | null {
  if (value === null || value === undefined) return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return null
    if (parsed.some((item) => typeof item !== "string")) return null
    return parsed as string[]
  } catch {
    return null
  }
}

export type ThreadPersona = {
  userId: string
  sessionId: string
  personaId: string
}

export type ThreadScreen = {
  userId: string
  sessionId: string
  display: number
  rfbPort: number
  lastActiveAt: number
}

export type ThreadScreenOutcomeKind = "done" | "later"

export type ThreadScreenOutcome = {
  userId: string
  sessionId: string
  stamp: string
  kind: ThreadScreenOutcomeKind
  updatedAt: number
}

export type ThreadTitleAuthor = "ob" | "user"

export type ThreadTitle = {
  userId: string
  sessionId: string
  title: string
  author: ThreadTitleAuthor
  createdAt: number
}

export type ThreadModel = {
  userId: string
  sessionId: string
  providerId: string | null
  modelId: string | null
  effort: string | null
  /** Omitted = keep the stored agent (#168); null clears it. */
  agent?: string | null
}

export type PendingSkillRow = {
  userId: string
  scope?: string
  name: string
  previousName: string
  description: string
  body: string
  attempts: number
  lastError: string
  createdAt: number
  updatedAt: number
}

export type VikingProjectVisibility = "restricted" | "company"
export type VikingProjectRole = "viewer" | "editor" | "admin"

export type VikingProjectRow = {
  id: string
  slug: string
  name: string
  description: string
  visibility: VikingProjectVisibility
  accountId: string
  createdBy: string | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export type VikingProjectMemberRow = {
  projectId: string
  userId: string
  role: VikingProjectRole
  addedBy: string | null
  addedAt: number
}

export type ThreadVikingProjectRow = {
  userId: string
  sessionId: string
  projectId: string
}

export type SandboxProfileRow = {
  id: string
  userId: string
  name: string
  /** JSON capability grant, shape validated in apps/control sandbox.ts. */
  profile: string
  createdAt: number
  updatedAt: number
}

export type SandboxState = "starting" | "running" | "destroyed" | "error"

export type SandboxThreadRow = {
  id: string
  userId: string
  sessionId: string | null
  profileId: string | null
  /** Launch-time profile snapshot (JSON); the running source of truth. */
  profile: string
  container: string
  network: string
  tokenHash: string
  state: SandboxState
  createdAt: number
  expiresAt: number
  lastActiveAt: number
}

export type ThreadQueueItem = {
  id: string
  userId: string
  sessionId: string
  seq: number
  text: string
  /** JSON of the joined files exactly as the composer would send them. */
  files: string
  /** JSON wake provenance for internal returns; null for user messages. */
  meta: string | null
  createdAt: number
}

export type ThreadDir = {
  id: string
  userId: string
  name: string
  /** Team project this folder's threads are about (null = none). */
  projectId: string | null
  createdAt: number
}

export type ThreadDirAssignment = {
  userId: string
  sessionId: string
  dirId: string
}

export const THREAD_DRAFTS_MAX_PER_USER = 50
export const THREAD_DRAFT_MAX_TOMBSTONES = 200
export const THREAD_DRAFT_TOMBSTONE_TTL_MS = 14 * 24 * 60 * 60 * 1000

export type ThreadDraftRow = {
  userId: string
  id: string
  text: string
  personaId: string
  dirId: string | null
  projectId: string | null
  unlimitedSteps: boolean
  sandboxProfile: string | null
  modelKey: string | null
  effort: string | null
  version: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export type ThreadDraftTombstone = {
  id: string
  version: number
  deletedAt: number
}

export type ThreadDraftUpsertInput = {
  id: string
  text: string
  personaId: string
  dirId: string | null
  projectId: string | null
  unlimitedSteps: boolean
  sandboxProfile: string | null
  modelKey: string | null
  effort: string | null
  baseVersion?: number | null
  now?: number
}

export type ThreadDraftUpsertResult =
  | { status: "ok"; draft: ThreadDraftRow }
  | { status: "conflict"; draft: ThreadDraftRow }
  | { status: "limit" }

export type ThreadDraftDeleteResult =
  | { status: "deleted"; tombstone: ThreadDraftTombstone }
  | { status: "conflict"; draft: ThreadDraftRow }
  | { status: "missing" }

export type CatalogKind = "skill" | "mcp"

export type CatalogDir = {
  id: string
  userId: string
  kind: CatalogKind
  label: string
  position: number
  createdAt: number
}

export type CatalogDirItem = {
  userId: string
  kind: CatalogKind
  name: string
  dirId: string
}

export type Council = {
  id: string
  userId: string
  name: string
  createdAt: number
}

export type CouncilMember = {
  briefAt?: number | null
  councilId: string
  userId: string
  sessionId: string
  role: string
  createdAt: number
}

export type DelegationKind = "council" | "persona"

export type DelegationWatch = {
  id: string
  userId: string
  kind: DelegationKind
  creatorSessionId: string
  subjectSessionId: string
  councilId: string | null
  createdAt: number
  wokenAt: number | null
  pending: boolean
}

/** One thread split: `sessionId` is the branch, forked from `sourceSessionId`. */
export type ThreadFork = {
  userId: string
  sessionId: string
  sourceSessionId: string
  messageId: string
  /** When the split happened. */
  createdAt: number
}

export type ThreadRelayGrant = {
  id: string
  userId: string
  targetSessionId: string
  tokenHash: string
  remainingUses: number
  createdAt: number
  expiresAt: number
  revokedAt: number | null
  lastUsedAt: number | null
}

export type CronScheduleKind = "cron" | "every" | "at"
/**
 * `post` is a deferred thread follow-up (`ob-thread post ID --at TIME`):
 * the one-shot job delivers its message into `targetSessionId` instead of
 * running an agent in a fresh cron session. Created only by that route.
 */
export type CronRunKind = "prompt" | "script" | "both" | "auto" | "post"

export type CronJob = {
  id: string
  userId: string
  name: string
  message: string
  kind: CronScheduleKind
  cronExpr: string | null
  everySeconds: number | null
  atMs: number | null
  enabled: boolean
  deleteAfterRun: boolean
  sessionId: string | null
  createdAt: number
  lastRunAt: number | null
  nextRunAt: number | null
  runCount: number
  lastError: string | null
  providerId: string | null
  modelId: string | null
  personaId: string | null
  runKind: CronRunKind
  script: string | null
  // Optional so every existing row literal stays valid; a row read back
  // from the database always carries it (null outside run kind "post").
  targetSessionId?: string | null
}

export type {
  GuardQuestionSpec,
  GuardReviewContext,
  QuestionSpec,
} from "./schema"
export type AgentQuestion = typeof agentQuestions.$inferSelect

export type CronNotice = {
  id: string
  userId: string
  jobId: string
  jobName: string
  runSessionId: string | null
  /** The visible thread survives the temporary run and a spent one-shot job. */
  deliverySessionId?: string | null
  runContext?: (typeof cronNotices.$inferSelect)["runContext"]
  summary: string | null
  createdAt: number
  viewedAt: number | null
}

export type Project = {
  id: string
  userId: string
  name: string
  path: string
  createdAt: number
}

export type PluginCompatTestReceipt = {
  frameworkVersion: string
  pluginVersion: string
  ranAt: number
  ok: boolean
  summary: string
  failedChecks?: string[]
}

export type PluginAppliedLog = {
  configuration?: { reviewed: boolean; toolDigest?: string }
  reactUi?: {
    runtime: "react-v1"
    runtimeDigest: string
    html: string
    server: string
    revision: string
  }
  worker?: {
    digest: string
    revision: string
    trigger?: { path: string; binding: string; operation: string }
  }
  review?: { snapshot: string; revision: string; ownerSelected?: boolean }
  artifact?: {
    sha256: string
    source: "github_release" | "marketplace_r2"
    configGuideSha256?: string | null
  }
  personaIds: string[]
  cronJobIds: string[]
  skills: string[]
  keys: string[]
  tools: string[]
  opencode: boolean
  agentsMd?: boolean
  configGuide?: boolean
  tours?: unknown[]
  /** True when the plugin's page server imports @open-bot/plugin-server or declares minApiVersion >= 1.1.0. */
  usesPluginServer?: boolean
  /** Cached result of the sandboxed post-update/on-demand framework compatibility test. */
  compatTest?: PluginCompatTestReceipt
  /** Frozen installation payload; never reload an authorized adapter from the desktop. */
  inferenceAdapters?: Record<string, string>
  serviceWorkers?: Record<string, string>
  init?: { ranAt: number; ok: boolean; output: string }
  // Legacy snapshots only; effective names now live in per-account settings.
  mentionClashes?: { section: string; owner: string }[]
  // Non-blocking install notes, e.g. persona skill names that did not
  // resolve against the live skill catalog.
  warnings?: string[]
  // Per-server MCP connect status from the install/enable apply: "connected"
  // means the tools are already live in new threads; anything else says why
  // not and when the merged config loads.
  mcp?: Record<string, string>
  // Every MCP server name this install has ever merged into opencode.json,
  // across versions — uninstall sweeps the union so a name dropped from a
  // later manifest cannot leak as an orphan entry.
  mcpNames?: string[]
}

export type InstalledPluginSource = "marketplace" | "local"

export type InstalledPlugin = {
  frameRevision?: string
  id: string
  userId: string
  pluginId: string
  version: string
  manifest: Record<string, unknown>
  readme: string | null
  enabled: boolean
  source: InstalledPluginSource
  localPath: string | null
  applied: PluginAppliedLog
  latestVersion: string | null
  latestCheckedAt: number | null
  webhookToken: string | null
  createdAt: number
  updatedAt: number
}

export type PluginSetting = {
  key: string
  value: string
  updatedAt: number
}

export type WorkspaceMedia = {
  id: string
  userId: string
  sessionId: string
  messageId: string
  path: string
  mime: string
  bytes: number
  /** Pixel size read from the image header; null for other media or older rows. */
  width: number | null
  height: number | null
  createdAt: number
}

export type MediaKind = "image" | "video" | "model3d" | "file"

export type MediaAlbum = {
  id: string
  userId: string
  name: string
  sessionId: string | null
  createdAt: number
}

export type MediaItem = {
  id: string
  userId: string
  albumId: string
  kind: MediaKind
  name: string
  title: string
  mime: string
  bytes: number
  sha256: string
  sourcePath: string
  sessionId: string | null
  messageId: string | null
  createdAt: number
}

export function emptyAppliedLog(): PluginAppliedLog {
  return {
    personaIds: [],
    cronJobIds: [],
    skills: [],
    keys: [],
    tools: [],
    opencode: false,
  }
}

function mapInstalledPlugin(
  row: typeof installedPlugins.$inferSelect | undefined,
): InstalledPlugin | null {
  if (!row) return null
  let manifest: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(row.manifest)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      manifest = parsed as Record<string, unknown>
    }
  } catch {
    manifest = {}
  }
  let applied = emptyAppliedLog()
  try {
    const parsed = JSON.parse(row.applied)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      applied = { ...emptyAppliedLog(), ...(parsed as PluginAppliedLog) }
    }
  } catch {
    applied = emptyAppliedLog()
  }
  return {
    id: row.id,
    frameRevision: row.frameRevision,
    userId: row.userId,
    pluginId: row.pluginId,
    version: row.version,
    manifest,
    readme: row.readme,
    enabled: row.enabled,
    source: row.source === "local" ? "local" : "marketplace",
    localPath: row.localPath ?? null,
    applied,
    latestVersion: row.latestVersion ?? null,
    latestCheckedAt: row.latestCheckedAt ?? null,
    webhookToken: row.webhookToken ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

const migrationsFolder = join(
  dirname(fileURLToPath(import.meta.url)),
  "../drizzle",
)

const desktopColumns = {
  userId: desktops.userId,
  llmToken: desktops.llmToken,
  opencodePassword: desktops.opencodePassword,
  vikingKey: desktops.vikingKey,
  selectedProvider: desktops.selectedProvider,
  selectedModel: desktops.selectedModel,
  thinkingEffort: desktops.thinkingEffort,
  lastActiveAt: desktops.lastActiveAt,
  memoryMb: desktops.memoryMb,
  diskGb: desktops.diskGb,
  cpuCores: desktops.cpuCores,
  agentStepCap: desktops.agentStepCap,
}

function mapPasskey(row: typeof userPasskeys.$inferSelect): UserPasskey {
  let transports: string[] = []
  try {
    const parsed: unknown = JSON.parse(row.transports)
    if (Array.isArray(parsed)) {
      transports = parsed.filter(
        (item): item is string => typeof item === "string",
      )
    }
  } catch {
    transports = []
  }
  return { ...row, transports }
}

function mapUser(row: typeof users.$inferSelect | undefined): User | null {
  if (!row) return null
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.passwordHash,
    role: row.role === "admin" ? "admin" : "user",
    createdAt: row.createdAt,
    mustChangePassword: row.mustChangePassword,
    disabled: row.disabled,
    marketplaceApiKey: row.marketplaceApiKey ?? null,
  }
}

export const interruptedDispatch =
  "Scheduled dispatch interrupted. Check the destination before running again."

// Enabling an old one-shot or restoring its original schedule must not
// resurrect a consumed occurrence or erase an already scheduled retry.
function unclaimedTime(next: number | null) {
  if (next === null) return null
  return sql<
    number | null
  >`CASE WHEN ${cronJobs.claimedDueAt} >= ${next} THEN ${cronJobs.nextRunAt} ELSE ${next} END`
}

function mapCronJob(row: typeof cronJobs.$inferSelect): CronJob {
  const kind =
    row.kind === "cron" || row.kind === "every" || row.kind === "at"
      ? row.kind
      : "every"
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    message: row.message,
    kind,
    cronExpr: row.cronExpr,
    everySeconds: row.everySeconds,
    atMs: row.atMs,
    enabled: row.enabled,
    deleteAfterRun: row.deleteAfterRun,
    sessionId: row.sessionId,
    createdAt: row.createdAt,
    lastRunAt: row.lastRunAt,
    nextRunAt: row.nextRunAt,
    runCount: row.runCount,
    lastError: row.lastError,
    providerId: row.providerId,
    modelId: row.modelId,
    personaId: row.personaId,
    runKind:
      row.runKind === "script" ||
      row.runKind === "both" ||
      row.runKind === "auto" ||
      row.runKind === "post"
        ? row.runKind
        : "prompt",
    script: row.script,
    targetSessionId: row.targetSessionId ?? null,
  }
}

function mapCronNotice(row: typeof cronNotices.$inferSelect): CronNotice {
  return {
    id: row.id,
    userId: row.userId,
    jobId: row.jobId,
    jobName: row.jobName,
    runSessionId: row.runSessionId,
    deliverySessionId: row.deliverySessionId,
    runContext: row.runContext,
    summary: row.summary,
    createdAt: row.createdAt,
    viewedAt: row.viewedAt,
  }
}

export type UserKeyFields = {
  apiKey: string
  accountId: string
  gatewayId: string
  gatewayToken: string
  gatewaySlug: string
  baseUrl: string
}

function rowFromUserKeys(row: typeof userKeys.$inferSelect): UserKey {
  return {
    userId: row.userId,
    slug: row.slug,
    apiKey: row.apiKey ?? "",
    accountId: row.accountId ?? "",
    gatewayId: row.gatewayId ?? "",
    gatewayToken: row.gatewayToken ?? "",
    gatewaySlug: row.gatewaySlug ?? "",
    baseUrl: row.baseUrl ?? "",
    updatedAt: row.updatedAt,
  }
}

function rowFromTeamKeys(row: typeof teamKeys.$inferSelect): TeamKey {
  return {
    slug: row.slug,
    apiKey: row.apiKey ?? "",
    accountId: row.accountId ?? "",
    gatewayId: row.gatewayId ?? "",
    gatewayToken: row.gatewayToken ?? "",
    gatewaySlug: row.gatewaySlug ?? "",
    baseUrl: row.baseUrl ?? "",
    updatedAt: row.updatedAt,
  }
}

function asMediaItem(row: {
  id: string
  userId: string
  albumId: string
  kind: string
  name: string
  title: string
  mime: string
  bytes: number
  sha256: string
  sourcePath: string
  sessionId: string | null
  messageId: string | null
  createdAt: number
}): MediaItem {
  const kind: MediaKind =
    row.kind === "image" ||
    row.kind === "video" ||
    row.kind === "model3d" ||
    row.kind === "file"
      ? row.kind
      : "file"
  return { ...row, kind }
}

// Account deletion and desktop reset must clear the same per-user preferences.
function desktopSettingKeys(userId: string) {
  return [
    `sub_usage_state:${userId}`,
    `sub_usage_latches:${userId}`,
    `message_middleware:${userId}`,
    `plugin_interactions:${userId}`,
    `plugin_review_requests:${userId}`,
    `plugin_embed_layout:${userId}`,
    `plugin_names:${userId}`,
    `plugin_appearance:${userId}`,
    `plugin_language:${userId}`,
    `plugin_stacks:${userId}`,
    `plugin_stack_installs:${userId}`,
    `plugin_stack_receipts:${userId}`,
    `plugin_dependencies:${userId}`,
    `plugin_services:${userId}`,
    `plugin_install_receipts:${userId}`,
    `plugin_delivery:${userId}`,
    `plugin_creator:${userId}`,
    `tour:${userId}`,
    `tour_custom:${userId}`,
    `tour_laya:${userId}`,
    `setup_state:${userId}`,
    `setup_laya:${userId}`,
    `companion_tasks:${userId}`,
    `guard-active:${userId}`,
    `notify_policy:${userId}`,
    `question_history:${userId}`,
    `ai_grants:${userId}`,
  ]
}

export type ThreadDeletion = typeof threadDeletions.$inferSelect

export function openDatabase(path: string) {
  mkdirSync(dirname(path), { recursive: true })
  const sqlite = new Database(path)
  const currentFile = databaseFile(path)
  sqlite.exec("PRAGMA journal_mode = WAL")
  // Concurrent control-plane processes (thread screens, cron, the server)
  // write at once; without a busy timeout they die instantly on SQLITE_BUSY.
  sqlite.exec("PRAGMA busy_timeout = 10000")
  applyMigrations(sqlite, migrationsFolder)
  return databaseClient(sqlite, path, currentFile)
}

// Pilot readers use the dashboard's existing queries against a live file.
// Never initialize the schema, enable WAL or fall back to a writable handle.
export function openDatabaseReader(path: string) {
  const sqlite = new Database(path, { readonly: true })
  try {
    return databaseClient(sqlite, path)
  } catch (error) {
    sqlite.close()
    throw error
  }
}

// Retain the original identity at open. A long-lived SQLite handle can
// still read an unlinked database after its pathname has been replaced.
function databaseFile(path: string) {
  if (path === ":memory:") return () => null
  const original = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  return () => {
    const file = lstatSync(path, { bigint: true })
    if (
      !original?.isFile() ||
      original.nlink !== 1n ||
      !file.isFile() ||
      file.nlink !== 1n ||
      file.dev !== original.dev ||
      file.ino !== original.ino ||
      realpathSync.native(path) !== path
    )
      throw Error("Controller file changed")
    return path
  }
}

function databaseClient(
  sqlite: Database,
  path: string,
  currentFile = databaseFile(path),
) {
  const orm = drizzle(sqlite, {
    schema: {
      users,
      sessions,
      invites,
      desktops,
      usageEvents,
      vikingProvider,
      cronJobs,
      cronNotices,
      personas,
      threadPersonas,
      threadScreenOutcomes,
      threadScreens,
      improvements,
      projects,
      chatRendererFiles,
      installedPlugins,
      pluginSettings,
      dashboardLayouts,
      appSettings,
      workspaceMedia,
      watchdogFindings,
    },
  })

  const workers = workerStore(sqlite)
  return {
    currentFile,
    workers,
    placement: placementStore(sqlite),
    chrome: chromeStore(sqlite),
    assertLocalBackup: () => assertLocalBackup(sqlite),
    get scaling() {
      return scalingJournal(sqlite)
    },
    sites: siteStore(sqlite),
    hosting: hostingStore(sqlite),
    objects: objectStore(sqlite, path),
    createUser(user: User) {
      orm.insert(users).values(user).run()
    },
    userByEmail(email: string) {
      return mapUser(
        orm.select().from(users).where(eq(users.email, email)).get(),
      )
    },
    userById(id: string) {
      return mapUser(orm.select().from(users).where(eq(users.id, id)).get())
    },
    setMarketplaceKey(userId: string, key: string | null) {
      orm
        .update(users)
        .set({ marketplaceApiKey: key })
        .where(eq(users.id, userId))
        .run()
    },
    setPendingPasswordHash(userId: string, passwordHash: string) {
      orm
        .update(users)
        .set({ passwordHash })
        .where(and(eq(users.id, userId), eq(users.mustChangePassword, true)))
        .run()
    },
    setCredentials(userId: string, email: string, passwordHash: string) {
      orm
        .update(users)
        .set({ email, passwordHash, mustChangePassword: false })
        .where(eq(users.id, userId))
        .run()
    },
    userCount() {
      const row = orm.select({ n: count() }).from(users).get()
      return Number(row?.n ?? 0)
    },
    createSession(session: Session) {
      orm.insert(sessions).values(session).run()
    },
    // Check each dashboard socket without reading the user's full profile.
    dashboardSessionActive(userId: string, sessionHash: string, now: number) {
      return Boolean(
        sqlite
          .query(`
            SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ? AND s.expires_at > ? AND u.id = ?
              AND u.disabled = 0 AND u.must_change_password = 0
          `)
          .get(sessionHash, now, userId),
      )
    },
    sessionByHash(tokenHash: string) {
      return (
        orm
          .select()
          .from(sessions)
          .where(eq(sessions.tokenHash, tokenHash))
          .get() ?? null
      )
    },
    // Terminal traffic can be frequent. Validate the session and personal
    // working directory in one indexed read, without loading provider data.
    projectTerminalAuthorized(
      userId: string,
      sessionHash: string,
      desktopToken: string,
      personalProjectId: string | null,
      path: string,
      now: number,
    ) {
      return Boolean(
        sqlite
          .query(`
            SELECT 1 FROM sessions s
            JOIN users u ON u.id = s.user_id
            JOIN desktops d ON d.user_id = u.id
            WHERE s.token_hash = ? AND s.expires_at > ? AND u.id = ?
              AND u.disabled = 0 AND u.must_change_password = 0
              AND d.llm_token = ?
              AND (? IS NULL OR EXISTS (
                SELECT 1 FROM projects p
                WHERE p.id = ? AND p.user_id = u.id AND p.path = ?
              ))
          `)
          .get(
            sessionHash, now, userId, desktopToken,
            personalProjectId, personalProjectId, path,
          ),
      )
    },
    // Use one indexed read for a live desktop and, for dashboard requests,
    // its original login. Provider changes also depend on the current role.
    desktopAccessRole(
      userId: string,
      sessionHash: string | null,
      desktopToken: string,
      now: number,
    ): Role | null {
      const row = sqlite
        .query(`
          SELECT u.role FROM users u JOIN desktops d ON d.user_id = u.id
          WHERE u.id = ? AND u.disabled = 0 AND u.must_change_password = 0
            AND d.llm_token = ?
            AND (? IS NULL OR EXISTS (
              SELECT 1 FROM sessions s
              WHERE s.token_hash = ? AND s.user_id = u.id AND s.expires_at > ?
            ))
        `)
        .get(userId, desktopToken, sessionHash, sessionHash, now) as { role: Role } | null
      return row?.role ?? null
    },
    deleteSession(id: string) {
      orm.delete(sessions).where(eq(sessions.id, id)).run()
    },
    // --- two-factor auth ---
    getTotp(userId: string): UserTotp | null {
      const row = orm
        .select()
        .from(userTotp)
        .where(eq(userTotp.userId, userId))
        .get()
      return row ?? null
    },
    // (Re)starts TOTP enrollment: replaces any unconfirmed row. A
    // confirmed row is left untouched by the caller (disable first).
    setTotpPending(userId: string, secret: string) {
      orm
        .insert(userTotp)
        .values({ userId, secret, createdAt: Date.now() })
        .onConflictDoUpdate({
          target: userTotp.userId,
          set: { secret, confirmedAt: null, lastUsedStep: -1 },
        })
        .run()
    },
    confirmTotp(userId: string, lastUsedStep: number) {
      orm
        .update(userTotp)
        .set({ confirmedAt: Date.now(), lastUsedStep })
        .where(eq(userTotp.userId, userId))
        .run()
    },
    setTotpLastStep(userId: string, step: number) {
      orm
        .update(userTotp)
        .set({ lastUsedStep: step })
        .where(eq(userTotp.userId, userId))
        .run()
    },
    deleteTotp(userId: string) {
      orm.delete(userTotp).where(eq(userTotp.userId, userId)).run()
    },
    // Replaces the whole recovery-code set (generation + regeneration).
    replaceRecoveryCodes(userId: string, codeHashes: string[]) {
      orm.transaction((tx) => {
        tx.delete(userRecoveryCodes)
          .where(eq(userRecoveryCodes.userId, userId))
          .run()
        const now = Date.now()
        for (const codeHash of codeHashes) {
          tx.insert(userRecoveryCodes)
            .values({
              id: crypto.randomUUID(),
              userId,
              codeHash,
              createdAt: now,
            })
            .run()
        }
      })
    },
    recoveryCodesRemaining(userId: string) {
      const row = orm
        .select({ n: count() })
        .from(userRecoveryCodes)
        .where(
          and(
            eq(userRecoveryCodes.userId, userId),
            isNull(userRecoveryCodes.usedAt),
          ),
        )
        .get()
      return Number(row?.n ?? 0)
    },
    // Consumes one unused recovery code by hash; true when it matched.
    useRecoveryCode(userId: string, codeHash: string) {
      const rows = orm
        .update(userRecoveryCodes)
        .set({ usedAt: Date.now() })
        .where(
          and(
            eq(userRecoveryCodes.userId, userId),
            eq(userRecoveryCodes.codeHash, codeHash),
            isNull(userRecoveryCodes.usedAt),
          ),
        )
        .returning({ id: userRecoveryCodes.id })
        .all()
      return rows.length > 0
    },
    deleteRecoveryCodes(userId: string) {
      orm
        .delete(userRecoveryCodes)
        .where(eq(userRecoveryCodes.userId, userId))
        .run()
    },
    listPasskeys(userId: string): UserPasskey[] {
      return orm
        .select()
        .from(userPasskeys)
        .where(eq(userPasskeys.userId, userId))
        .all()
        .map(mapPasskey)
    },
    passkeyById(id: string): UserPasskey | null {
      const row = orm
        .select()
        .from(userPasskeys)
        .where(eq(userPasskeys.id, id))
        .get()
      return row ? mapPasskey(row) : null
    },
    addPasskey(passkey: UserPasskey) {
      orm
        .insert(userPasskeys)
        .values({
          ...passkey,
          transports: JSON.stringify(passkey.transports),
        })
        .run()
    },
    updatePasskeyUse(id: string, counter: number) {
      orm
        .update(userPasskeys)
        .set({ counter, lastUsedAt: Date.now() })
        .where(eq(userPasskeys.id, id))
        .run()
    },
    deletePasskey(userId: string, id: string) {
      const rows = orm
        .delete(userPasskeys)
        .where(and(eq(userPasskeys.userId, userId), eq(userPasskeys.id, id)))
        .returning({ id: userPasskeys.id })
        .all()
      return rows.length > 0
    },
    deleteTwoFactor(userId: string) {
      orm.transaction((tx) => {
        tx.delete(userTotp).where(eq(userTotp.userId, userId)).run()
        tx.delete(userRecoveryCodes)
          .where(eq(userRecoveryCodes.userId, userId))
          .run()
        tx.delete(userPasskeys).where(eq(userPasskeys.userId, userId)).run()
      })
    },
    createInvite(code: string, email: string | null) {
      orm.insert(invites).values({ code, email, createdAt: Date.now() }).run()
    },
    inviteAvailable(code: string) {
      return !!orm.select({ code: invites.code }).from(invites)
        .where(and(eq(invites.code, code), isNull(invites.usedAt))).get()
    },
    takeInvite(code: string) {
      const row =
        orm
          .select({
            code: invites.code,
            email: invites.email,
            usedAt: invites.usedAt,
          })
          .from(invites)
          .where(eq(invites.code, code))
          .get() ?? null
      if (!row || row.usedAt) return null
      orm
        .update(invites)
        .set({ usedAt: Date.now() })
        .where(eq(invites.code, code))
        .run()
      return row
    },
    ensureDesktop(
      desktop: Omit<
        Desktop,
        "memoryMb" | "diskGb" | "cpuCores" | "agentStepCap"
      >,
    ) {
      orm.insert(desktops).values(desktop).onConflictDoNothing().run()
    },
    desktop(userId: string) {
      return (
        orm
          .select(desktopColumns)
          .from(desktops)
          .where(eq(desktops.userId, userId))
          .get() ?? null
      )
    },
    updateDesktopLimits(
      userId: string,
      limits: {
        memoryMb?: number | null
        diskGb?: number | null
        cpuCores?: number | null
      },
    ) {
      const set: {
        memoryMb?: number | null
        diskGb?: number | null
        cpuCores?: number | null
      } = {}
      if ("memoryMb" in limits) set.memoryMb = limits.memoryMb
      if ("diskGb" in limits) set.diskGb = limits.diskGb
      if ("cpuCores" in limits) set.cpuCores = limits.cpuCores
      if (Object.keys(set).length === 0) return
      orm.update(desktops).set(set).where(eq(desktops.userId, userId)).run()
    },
    updateDesktopAgentStepCap(userId: string, stepCap: number | null) {
      orm
        .update(desktops)
        .set({ agentStepCap: stepCap })
        .where(eq(desktops.userId, userId))
        .run()
    },
    getRawVikingProvider(userId: string): VikingProvider | null {
      const own = orm
        .select({
          baseURL: desktops.vikingBaseUrl,
          apiKey: desktops.vikingApiKey,
          embedProvider: desktops.vikingEmbedProvider,
          embedAccountId: desktops.vikingEmbedAccountId,
          embedModel: desktops.vikingEmbedModel,
          embedDimension: desktops.vikingEmbedDimension,
          vlmModel: desktops.vikingVlmModel,
          vlmSource: desktops.vikingVlmSource,
          vlmProvider: desktops.vikingVlmProvider,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      if (!own || !(own.baseURL || own.embedProvider || own.embedModel)) {
        return null
      }
      const baseURL = own.baseURL ?? ""
      const embedModel = own.embedModel ?? ""
      const embedProvider = normalizeVikingEmbedProvider(
        own.embedProvider,
        baseURL,
        embedModel,
      )
      return {
        baseURL,
        apiKey: own.apiKey ?? "",
        embedProvider,
        embedAccountId:
          own.embedAccountId ??
          (embedProvider === "cloudflare-workers-ai"
            ? cloudflareAccountIdFromBaseURL(baseURL)
            : ""),
        embedModel,
        embedDimension: own.embedDimension ?? 1536,
        vlmModel: own.vlmModel ?? "",
        vlmSource: own.vlmSource === "opencode" ? "opencode" : "custom",
        vlmProvider: own.vlmProvider ?? "",
      }
    },
    getVikingProvider(userId?: string): VikingProvider | null {
      if (userId) {
        const own = this.getRawVikingProvider(userId)
        if (own) return own
      }
      const row = orm
        .select()
        .from(vikingProvider)
        .where(eq(vikingProvider.id, 1))
        .get()
      if (!row) return null
      const embedProvider = normalizeVikingEmbedProvider(
        row.embedProvider,
        row.baseURL,
        row.embedModel,
      )
      return {
        baseURL: row.baseURL,
        apiKey: row.apiKey,
        embedProvider,
        embedAccountId:
          row.embedAccountId ??
          (embedProvider === "cloudflare-workers-ai"
            ? cloudflareAccountIdFromBaseURL(row.baseURL)
            : ""),
        embedModel: row.embedModel,
        embedDimension: row.embedDimension,
        vlmModel: row.vlmModel,
        vlmSource: row.vlmSource === "opencode" ? "opencode" : "custom",
        vlmProvider: row.vlmProvider ?? "",
      }
    },
    setVikingProvider(value: VikingProvider) {
      orm
        .insert(vikingProvider)
        .values({ id: 1, ...value })
        .onConflictDoUpdate({
          target: vikingProvider.id,
          set: value,
        })
        .run()
    },
    setUserVikingProvider(userId: string, value: VikingProvider) {
      orm
        .update(desktops)
        .set({
          vikingBaseUrl: value.baseURL,
          vikingApiKey: value.apiKey,
          vikingEmbedProvider: value.embedProvider,
          vikingEmbedAccountId: value.embedAccountId,
          vikingEmbedModel: value.embedModel,
          vikingEmbedDimension: value.embedDimension,
          vikingVlmModel: value.vlmModel,
          vikingVlmSource: value.vlmSource,
          vikingVlmProvider: value.vlmProvider,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    getRawImageProvider(userId: string): ImageProvider | null {
      const row = orm
        .select({
          provider: desktops.imageProvider,
          accountId: desktops.imageAccountId,
          apiKey: desktops.imageApiKey,
          model: desktops.imageModel,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      if (!row?.provider) return null
      return {
        provider: row.provider,
        accountId: row.accountId ?? "",
        apiKey: row.apiKey ?? "",
        model: row.model ?? "",
      }
    },
    getImageProvider(userId: string): ImageProvider | null {
      const row = orm
        .select({
          provider: desktops.imageProvider,
          accountId: desktops.imageAccountId,
          apiKey: desktops.imageApiKey,
          model: desktops.imageModel,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      if (!row?.provider || !row.apiKey || !row.model) return null
      return {
        provider: row.provider,
        accountId: row.accountId ?? "",
        apiKey: row.apiKey,
        model: row.model,
      }
    },
    setImageProvider(userId: string, value: ImageProvider) {
      orm
        .update(desktops)
        .set({
          imageProvider: value.provider,
          imageAccountId: value.accountId,
          imageApiKey: value.apiKey,
          imageModel: value.model,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    clearImageProvider(userId: string) {
      orm
        .update(desktops)
        .set({
          imageProvider: null,
          imageAccountId: null,
          imageApiKey: null,
          imageModel: null,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    getRawVideoProvider(userId: string): VideoProvider | null {
      const row = orm
        .select({
          provider: desktops.videoProvider,
          accountId: desktops.videoAccountId,
          apiKey: desktops.videoApiKey,
          model: desktops.videoModel,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      if (!row?.provider) return null
      return {
        provider: row.provider,
        accountId: row.accountId ?? "",
        apiKey: row.apiKey ?? "",
        model: row.model ?? "",
      }
    },
    getVideoProvider(userId: string): VideoProvider | null {
      const row = orm
        .select({
          provider: desktops.videoProvider,
          accountId: desktops.videoAccountId,
          apiKey: desktops.videoApiKey,
          model: desktops.videoModel,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      if (!row?.provider || !row.apiKey || !row.model) return null
      return {
        provider: row.provider,
        accountId: row.accountId ?? "",
        apiKey: row.apiKey,
        model: row.model,
      }
    },
    setVideoProvider(userId: string, value: VideoProvider) {
      orm
        .update(desktops)
        .set({
          videoProvider: value.provider,
          videoAccountId: value.accountId,
          videoApiKey: value.apiKey,
          videoModel: value.model,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    clearVideoProvider(userId: string) {
      orm
        .update(desktops)
        .set({
          videoProvider: null,
          videoAccountId: null,
          videoApiKey: null,
          videoModel: null,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    getRawModel3dProvider(userId: string): Model3dProvider | null {
      const row = orm
        .select({
          provider: desktops.model3dProvider,
          accountId: desktops.model3dAccountId,
          apiKey: desktops.model3dApiKey,
          model: desktops.model3dModel,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      if (!row?.provider) return null
      return {
        provider: row.provider,
        accountId: row.accountId ?? "",
        apiKey: row.apiKey ?? "",
        model: row.model ?? "",
      }
    },
    getModel3dProvider(userId: string): Model3dProvider | null {
      const row = orm
        .select({
          provider: desktops.model3dProvider,
          accountId: desktops.model3dAccountId,
          apiKey: desktops.model3dApiKey,
          model: desktops.model3dModel,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      if (!row?.provider || !row.apiKey || !row.model) return null
      return {
        provider: row.provider,
        accountId: row.accountId ?? "",
        apiKey: row.apiKey,
        model: row.model,
      }
    },
    setModel3dProvider(userId: string, value: Model3dProvider) {
      orm
        .update(desktops)
        .set({
          model3dProvider: value.provider,
          model3dAccountId: value.accountId,
          model3dApiKey: value.apiKey,
          model3dModel: value.model,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    clearModel3dProvider(userId: string) {
      orm
        .update(desktops)
        .set({
          model3dProvider: null,
          model3dAccountId: null,
          model3dApiKey: null,
          model3dModel: null,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    getSystem1(userId: string): System1Provider | null {
      const row = orm
        .select({
          provider: desktops.system1Provider,
          endpoint: desktops.system1Endpoint,
          apiKey: desktops.system1ApiKey,
          gatewayToken: desktops.system1GatewayToken,
          model: desktops.system1Model,
          accountId: desktops.system1AccountId,
          gatewayId: desktops.system1GatewayId,
          slug: desktops.system1Slug,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      if (!row?.provider || !row.endpoint) return null
      return {
        provider: row.provider,
        endpoint: row.endpoint,
        apiKey: row.apiKey ?? "",
        gatewayToken: row.gatewayToken ?? "",
        model: row.model ?? "",
        accountId: row.accountId ?? "",
        gatewayId: row.gatewayId ?? "",
        slug: row.slug ?? "",
      }
    },
    setSystem1(userId: string, value: System1Provider) {
      orm
        .update(desktops)
        .set({
          system1Provider: value.provider,
          system1Endpoint: value.endpoint,
          system1ApiKey: value.apiKey,
          system1GatewayToken: value.gatewayToken,
          system1Model: value.model,
          system1AccountId: value.accountId,
          system1GatewayId: value.gatewayId,
          system1Slug: value.slug,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    clearSystem1(userId: string) {
      orm
        .update(desktops)
        .set({
          system1Provider: null,
          system1Endpoint: null,
          system1ApiKey: null,
          system1GatewayToken: null,
          system1Model: null,
          system1AccountId: null,
          system1GatewayId: null,
          system1Slug: null,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    getVoiceConfig(userId: string): VoiceConfig {
      const row = orm
        .select({
          sttProvider: desktops.sttProvider,
          sttAccountId: desktops.sttAccountId,
          sttApiKey: desktops.sttApiKey,
          sttModel: desktops.sttModel,
          ttsProvider: desktops.ttsProvider,
          ttsAccountId: desktops.ttsAccountId,
          ttsApiKey: desktops.ttsApiKey,
          ttsModel: desktops.ttsModel,
          ttsVoice: desktops.ttsVoice,
          language: desktops.voiceLanguage,
          sttLanguage: desktops.sttLanguage,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      return {
        sttProvider: row?.sttProvider ?? "",
        sttAccountId: row?.sttAccountId ?? "",
        sttApiKey: row?.sttApiKey ?? "",
        sttModel: row?.sttModel ?? "",
        ttsProvider: row?.ttsProvider ?? "",
        ttsAccountId: row?.ttsAccountId ?? "",
        ttsApiKey: row?.ttsApiKey ?? "",
        ttsModel: row?.ttsModel ?? "",
        ttsVoice: row?.ttsVoice ?? "",
        language: row?.language ?? "",
        ...(row?.sttLanguage != null && { sttLanguage: row.sttLanguage }),
      }
    },
    setVoiceLanguages(
      userId: string,
      { language, sttLanguage }: Pick<VoiceConfig, "language" | "sttLanguage">,
    ) {
      orm
        .update(desktops)
        .set({ voiceLanguage: language, sttLanguage: sttLanguage ?? null })
        .where(eq(desktops.userId, userId))
        .run()
    },
    setTtsVoice(userId: string, ttsVoice: string) {
      orm
        .update(desktops)
        .set({ ttsVoice })
        .where(eq(desktops.userId, userId))
        .run()
    },
    setVoiceConfig(userId: string, value: VoiceConfig) {
      orm
        .update(desktops)
        .set({
          sttProvider: value.sttProvider,
          sttAccountId: value.sttAccountId,
          sttApiKey: value.sttApiKey,
          sttModel: value.sttModel,
          ttsProvider: value.ttsProvider,
          ttsAccountId: value.ttsAccountId,
          ttsApiKey: value.ttsApiKey,
          ttsModel: value.ttsModel,
          ttsVoice: value.ttsVoice,
          voiceLanguage: value.language,
          sttLanguage: value.sttLanguage ?? null,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    clearVoiceConfig(userId: string) {
      orm
        .update(desktops)
        .set({
          sttProvider: null,
          sttAccountId: null,
          sttApiKey: null,
          sttModel: null,
          ttsProvider: null,
          ttsAccountId: null,
          ttsApiKey: null,
          ttsModel: null,
          ttsVoice: null,
          voiceLanguage: null,
          sttLanguage: null,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    getWatchdogConfig(userId: string): WatchdogConfig {
      const row = orm
        .select({
          enabled: desktops.watchdogEnabled,
          stopOnHigh: desktops.watchdogStopOnHigh,
          provider: desktops.watchdogProvider,
          accountId: desktops.watchdogAccountId,
          apiKey: desktops.watchdogApiKey,
          model: desktops.watchdogModel,
          baseUrl: desktops.watchdogBaseUrl,
        })
        .from(desktops)
        .where(eq(desktops.userId, userId))
        .get()
      return {
        enabled: row?.enabled ?? true,
        stopOnHigh: row?.stopOnHigh ?? true,
        provider: row?.provider ?? "",
        accountId: row?.accountId ?? "",
        apiKey: row?.apiKey ?? "",
        model: row?.model ?? "",
        baseUrl: row?.baseUrl ?? "",
      }
    },
    setWatchdogConfig(userId: string, value: WatchdogConfig) {
      orm
        .update(desktops)
        .set({
          watchdogEnabled: value.enabled,
          watchdogStopOnHigh: value.stopOnHigh,
          watchdogProvider: value.provider || null,
          watchdogAccountId: value.accountId || null,
          watchdogApiKey: value.apiKey || null,
          watchdogModel: value.model || null,
          watchdogBaseUrl: value.baseUrl || null,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    clearWatchdogProvider(userId: string) {
      orm
        .update(desktops)
        .set({
          watchdogProvider: null,
          watchdogAccountId: null,
          watchdogApiKey: null,
          watchdogModel: null,
          watchdogBaseUrl: null,
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    recentWatchdogFinding(
      userId: string,
      fingerprint: string,
      since: number,
    ): WatchdogFinding | null {
      const row = orm
        .select()
        .from(watchdogFindings)
        .where(
          and(
            eq(watchdogFindings.userId, userId),
            eq(watchdogFindings.fingerprint, fingerprint),
            gte(watchdogFindings.lastSeenAt, since),
          ),
        )
        .get()
      return row ?? null
    },
    insertWatchdogFinding(row: WatchdogFinding) {
      orm.insert(watchdogFindings).values(row).run()
    },
    bumpWatchdogFinding(
      id: string,
      patch: { hits: number; lastSeenAt: number; severity?: WatchdogSeverity },
    ) {
      orm
        .update(watchdogFindings)
        .set({
          hits: patch.hits,
          lastSeenAt: patch.lastSeenAt,
          ...(patch.severity ? { severity: patch.severity } : {}),
        })
        .where(eq(watchdogFindings.id, id))
        .run()
    },
    setWatchdogFindingAction(id: string, action: WatchdogFinding["action"]) {
      orm
        .update(watchdogFindings)
        .set({ action })
        .where(eq(watchdogFindings.id, id))
        .run()
    },
    /** Newest finding whose policy action stopped this session, if any. The
     *  thread-status receipt uses it to attribute a stalled turn to the
     *  watchdog instead of leaving the origin unknown (#169). */
    latestStoppedWatchdogFinding(
      userId: string,
      sessionId: string,
    ): WatchdogFinding | null {
      const row = orm
        .select()
        .from(watchdogFindings)
        .where(
          and(
            eq(watchdogFindings.userId, userId),
            eq(watchdogFindings.sessionId, sessionId),
            eq(watchdogFindings.action, "stopped"),
          ),
        )
        .orderBy(desc(watchdogFindings.lastSeenAt))
        .get()
      return row ?? null
    },
    watchdogFindingById(id: string, userId: string): WatchdogFinding | null {
      const row = orm
        .select()
        .from(watchdogFindings)
        .where(
          and(eq(watchdogFindings.id, id), eq(watchdogFindings.userId, userId)),
        )
        .get()
      return row ?? null
    },
    watchdogFindings(
      userId: string,
      opts: { status?: WatchdogFindingStatus; limit?: number } = {},
    ): WatchdogFinding[] {
      return orm
        .select()
        .from(watchdogFindings)
        .where(
          and(
            eq(watchdogFindings.userId, userId),
            opts.status ? eq(watchdogFindings.status, opts.status) : sql`1 = 1`,
          ),
        )
        .orderBy(desc(watchdogFindings.lastSeenAt))
        .limit(opts.limit ?? 100)
        .all()
    },
    setWatchdogFindingStatus(
      id: string,
      userId: string,
      status: WatchdogFindingStatus,
    ): WatchdogFinding | null {
      if (!this.watchdogFindingById(id, userId)) return null
      orm
        .update(watchdogFindings)
        .set({ status })
        .where(
          and(eq(watchdogFindings.id, id), eq(watchdogFindings.userId, userId)),
        )
        .run()
      return this.watchdogFindingById(id, userId)
    },
    pruneWatchdogFindings(userId: string, keep: number) {
      const rows = orm
        .select({ id: watchdogFindings.id })
        .from(watchdogFindings)
        .where(eq(watchdogFindings.userId, userId))
        .orderBy(desc(watchdogFindings.lastSeenAt), desc(watchdogFindings.id))
        .all()
      for (const row of rows.slice(keep)) {
        orm
          .delete(watchdogFindings)
          .where(eq(watchdogFindings.id, row.id))
          .run()
      }
    },
    desktopUserIds() {
      return orm
        .select({ userId: desktops.userId })
        .from(desktops)
        .all()
        .map((row) => row.userId)
    },
    getUserKeys(userId: string): UserKey[] {
      return orm
        .select()
        .from(userKeys)
        .where(eq(userKeys.userId, userId))
        .all()
        .map(rowFromUserKeys)
    },
    getUserKey(userId: string, slug: string): UserKey | null {
      const row = orm
        .select()
        .from(userKeys)
        .where(and(eq(userKeys.userId, userId), eq(userKeys.slug, slug)))
        .get()
      return row ? rowFromUserKeys(row) : null
    },
    setUserKey(userId: string, slug: string, value: UserKeyFields) {
      const updatedAt = Date.now()
      orm
        .insert(userKeys)
        .values({ userId, slug, ...value, updatedAt })
        .onConflictDoUpdate({
          target: [userKeys.userId, userKeys.slug],
          set: { ...value, updatedAt },
        })
        .run()
    },
    clearUserKey(userId: string, slug: string) {
      orm
        .delete(userKeys)
        .where(and(eq(userKeys.userId, userId), eq(userKeys.slug, slug)))
        .run()
    },
    clearUserKeys(userId: string) {
      orm.delete(userKeys).where(eq(userKeys.userId, userId)).run()
    },
    getTeamKey(slug: string): TeamKey | null {
      const row = orm
        .select()
        .from(teamKeys)
        .where(eq(teamKeys.slug, slug))
        .get()
      return row ? rowFromTeamKeys(row) : null
    },
    getTeamKeys(): TeamKey[] {
      return orm
        .select()
        .from(teamKeys)
        .orderBy(asc(teamKeys.slug))
        .all()
        .map(rowFromTeamKeys)
    },
    setTeamKey(slug: string, value: UserKeyFields) {
      const updatedAt = Date.now()
      orm
        .insert(teamKeys)
        .values({ slug, ...value, updatedAt })
        .onConflictDoUpdate({
          target: teamKeys.slug,
          set: { ...value, updatedAt },
        })
        .run()
    },
    getUserQuota(userId: string): UserQuota | null {
      const row = orm
        .select()
        .from(userQuotas)
        .where(eq(userQuotas.userId, userId))
        .get()
      return row ?? null
    },
    teamQuotaRows(since: number) {
      // A range scan on usage_user_time per account keeps historical rows
      // out of this report. Preserve accounts with no usage or desktop.
      return orm
        .select({
          userId: users.id,
          email: users.email,
          weeklyTokens: userQuotas.weeklyTokens,
          used: sql<number>`coalesce((
            select sum(${usageEvents.totalTokens}) from ${usageEvents}
            where ${usageEvents.userId} = ${users.id}
              and ${usageEvents.createdAt} >= ${since}
          ), 0)`,
          memoryMb: desktops.memoryMb,
          diskGb: desktops.diskGb,
          cpuCores: desktops.cpuCores,
        })
        .from(users)
        .leftJoin(userQuotas, eq(userQuotas.userId, users.id))
        .leftJoin(desktops, eq(desktops.userId, users.id))
        .orderBy(users.email)
        .all()
    },
    setUserQuota(userId: string, weeklyTokens: number | null) {
      const updatedAt = Date.now()
      orm
        .insert(userQuotas)
        .values({ userId, weeklyTokens, updatedAt })
        .onConflictDoUpdate({
          target: userQuotas.userId,
          set: { weeklyTokens, updatedAt },
        })
        .run()
    },
    touchDesktop(userId: string) {
      orm
        .update(desktops)
        .set({ lastActiveAt: Date.now() })
        .where(eq(desktops.userId, userId))
        .run()
    },
    clearDesktopModel(userId: string) {
      orm.update(desktops)
        .set({ selectedProvider: null, selectedModel: null, thinkingEffort: null })
        .where(eq(desktops.userId, userId)).run()
    },
    setModel(userId: string, provider: string, model: string) {
      orm
        .update(desktops)
        .set({
          selectedProvider: provider,
          selectedModel: model,
          lastActiveAt: Date.now(),
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    setThinkingEffort(userId: string, effort: string | null) {
      orm
        .update(desktops)
        .set({
          thinkingEffort: effort && effort.trim() !== "" ? effort.trim() : null,
          lastActiveAt: Date.now(),
        })
        .where(eq(desktops.userId, userId))
        .run()
    },
    idleDesktops(before: number) {
      return orm
        .select({ userId: desktops.userId })
        .from(desktops)
        .where(lt(desktops.lastActiveAt, before))
        .all()
    },
    activeDesktops(since: number) {
      return orm
        .select({ userId: desktops.userId })
        .from(desktops)
        .where(gte(desktops.lastActiveAt, since))
        .all()
    },
    createPersona(persona: Persona) {
      orm
        .insert(personas)
        .values({
          ...persona,
          skills: toJsonList(persona.skills),
          skillsExtra: toJsonList(persona.skillsExtra),
          mcp: toJsonList(persona.mcp),
          mcpExtra: toJsonList(persona.mcpExtra),
        })
        .run()
    },
    personas(userId: string): Persona[] {
      return orm
        .select()
        .from(personas)
        .where(eq(personas.userId, userId))
        .orderBy(personas.createdAt)
        .all()
        .map(mapPersona)
    },
    personaById(id: string, userId: string): Persona | null {
      const row = orm
        .select()
        .from(personas)
        .where(and(eq(personas.id, id), eq(personas.userId, userId)))
        .get()
      return row ? mapPersona(row) : null
    },
    updatePersona(
      id: string,
      userId: string,
      changes: {
        name?: string
        instruction?: string
        skills?: string[] | null
        skillsExtra?: string[] | null
        skillsNone?: boolean
        mcp?: string[] | null
        mcpExtra?: string[] | null
        mcpNone?: boolean
      },
    ) {
      if (!this.personaById(id, userId)) return null
      const set: Record<string, unknown> = {}
      if (changes.name !== undefined) set.name = changes.name
      if (changes.instruction !== undefined)
        set.instruction = changes.instruction
      if (changes.skills !== undefined) set.skills = toJsonList(changes.skills)
      if (changes.skillsExtra !== undefined)
        set.skillsExtra = toJsonList(changes.skillsExtra)
      if (changes.skillsNone !== undefined) set.skillsNone = changes.skillsNone
      if (changes.mcp !== undefined) set.mcp = toJsonList(changes.mcp)
      if (changes.mcpExtra !== undefined)
        set.mcpExtra = toJsonList(changes.mcpExtra)
      if (changes.mcpNone !== undefined) set.mcpNone = changes.mcpNone
      orm
        .update(personas)
        .set(set)
        .where(and(eq(personas.id, id), eq(personas.userId, userId)))
        .run()
      return this.personaById(id, userId)
    },
    deletePersona(id: string, userId: string) {
      if (!this.personaById(id, userId)) return false
      const now = Date.now()
      orm.transaction((tx) => {
        tx.delete(threadPersonas)
          .where(
            and(
              eq(threadPersonas.userId, userId),
              eq(threadPersonas.personaId, id),
            ),
          )
          .run()
        tx.update(threadDrafts)
          .set({
            personaId: "assistant",
            version: sql`${threadDrafts.version} + 1`,
            updatedAt: sql`MAX(${now}, ${threadDrafts.updatedAt} + 1)`,
          })
          .where(
            and(
              eq(threadDrafts.userId, userId),
              eq(threadDrafts.personaId, id),
              isNull(threadDrafts.deletedAt),
            ),
          )
          .run()
        tx.update(threadDrafts)
          .set({ deletedAt: threadDrafts.updatedAt })
          .where(
            and(
              eq(threadDrafts.userId, userId),
              isNull(threadDrafts.deletedAt),
              sql`TRIM(${threadDrafts.text}) = ''`,
              eq(threadDrafts.personaId, "assistant"),
              isNull(threadDrafts.dirId),
              isNull(threadDrafts.projectId),
              eq(threadDrafts.unlimitedSteps, false),
              isNull(threadDrafts.sandboxProfile),
              isNull(threadDrafts.modelKey),
              isNull(threadDrafts.effort),
            ),
          )
          .run()
        tx.delete(personas)
          .where(and(eq(personas.id, id), eq(personas.userId, userId)))
          .run()
      })
      return true
    },
    builtinPersonaScopes(userId: string): BuiltinPersonaScope[] {
      return orm
        .select()
        .from(builtinPersonaScopes)
        .where(eq(builtinPersonaScopes.userId, userId))
        .all()
        .map((row) => ({
          userId: row.userId,
          personaId: row.personaId,
          skillsExtra: fromJsonList(row.skillsExtra),
          skillsNone: Boolean(row.skillsNone),
          mcpExtra: fromJsonList(row.mcpExtra),
          mcpNone: Boolean(row.mcpNone),
        }))
    },
    setBuiltinPersonaScope(
      userId: string,
      personaId: string,
      changes: {
        skillsExtra?: string[] | null
        skillsNone?: boolean
        mcpExtra?: string[] | null
        mcpNone?: boolean
      },
    ) {
      const existing = orm
        .select()
        .from(builtinPersonaScopes)
        .where(
          and(
            eq(builtinPersonaScopes.userId, userId),
            eq(builtinPersonaScopes.personaId, personaId),
          ),
        )
        .get()
      const skillsExtra =
        changes.skillsExtra !== undefined
          ? toJsonList(changes.skillsExtra)
          : (existing?.skillsExtra ?? null)
      const skillsNone =
        changes.skillsNone ?? Boolean(existing?.skillsNone ?? false)
      const mcpExtra =
        changes.mcpExtra !== undefined
          ? toJsonList(changes.mcpExtra)
          : (existing?.mcpExtra ?? null)
      const mcpNone = changes.mcpNone ?? Boolean(existing?.mcpNone ?? false)
      orm
        .insert(builtinPersonaScopes)
        .values({
          userId,
          personaId,
          skillsExtra,
          skillsNone,
          mcpExtra,
          mcpNone,
        })
        .onConflictDoUpdate({
          target: [builtinPersonaScopes.userId, builtinPersonaScopes.personaId],
          set: { skillsExtra, skillsNone, mcpExtra, mcpNone },
        })
        .run()
    },
    setThreadPersona(userId: string, sessionId: string, personaId: string) {
      orm
        .insert(threadPersonas)
        .values({ userId, sessionId, personaId })
        .onConflictDoUpdate({
          target: [threadPersonas.userId, threadPersonas.sessionId],
          set: { personaId },
        })
        .run()
    },
    threadPersona(userId: string, sessionId: string) {
      return (
        orm
          .select()
          .from(threadPersonas)
          .where(
            and(
              eq(threadPersonas.userId, userId),
              eq(threadPersonas.sessionId, sessionId),
            ),
          )
          .get() ?? null
      )
    },
    threadPersonas(userId: string) {
      return orm
        .select()
        .from(threadPersonas)
        .where(eq(threadPersonas.userId, userId))
        .all()
    },
    clearThreadPersona(userId: string, sessionId: string) {
      orm
        .delete(threadPersonas)
        .where(
          and(
            eq(threadPersonas.userId, userId),
            eq(threadPersonas.sessionId, sessionId),
          ),
        )
        .run()
    },
    upsertThreadScreen(row: ThreadScreen) {
      orm
        .insert(threadScreens)
        .values(row)
        .onConflictDoUpdate({
          target: [threadScreens.userId, threadScreens.sessionId],
          set: {
            display: row.display,
            rfbPort: row.rfbPort,
            lastActiveAt: row.lastActiveAt,
          },
        })
        .run()
    },
    threadScreen(userId: string, sessionId: string) {
      return (
        orm
          .select()
          .from(threadScreens)
          .where(
            and(
              eq(threadScreens.userId, userId),
              eq(threadScreens.sessionId, sessionId),
            ),
          )
          .get() ?? null
      )
    },
    threadScreens(userId: string) {
      return orm
        .select()
        .from(threadScreens)
        .where(eq(threadScreens.userId, userId))
        .all()
    },
    clearThreadScreen(userId: string, sessionId: string) {
      orm
        .delete(threadScreens)
        .where(
          and(
            eq(threadScreens.userId, userId),
            eq(threadScreens.sessionId, sessionId),
          ),
        )
        .run()
    },
    setThreadScreenOutcome(row: ThreadScreenOutcome) {
      orm
        .insert(threadScreenOutcomes)
        .values(row)
        .onConflictDoUpdate({
          target: [threadScreenOutcomes.userId, threadScreenOutcomes.sessionId],
          set: {
            stamp: row.stamp,
            kind: row.kind,
            updatedAt: row.updatedAt,
          },
        })
        .run()
    },
    threadScreenOutcome(userId: string, sessionId: string): ThreadScreenOutcome | null {
      const row = orm
        .select()
        .from(threadScreenOutcomes)
        .where(
          and(
            eq(threadScreenOutcomes.userId, userId),
            eq(threadScreenOutcomes.sessionId, sessionId),
          ),
        )
        .get()
      if (!row) return null
      return {
        userId: row.userId,
        sessionId: row.sessionId,
        stamp: row.stamp,
        kind: row.kind === "done" ? "done" : "later",
        updatedAt: row.updatedAt,
      }
    },
    clearThreadScreenOutcome(userId: string, sessionId: string) {
      orm
        .delete(threadScreenOutcomes)
        .where(
          and(
            eq(threadScreenOutcomes.userId, userId),
            eq(threadScreenOutcomes.sessionId, sessionId),
          ),
        )
        .run()
    },
    setThreadTitle(row: ThreadTitle) {
      orm
        .insert(threadTitles)
        .values(row)
        .onConflictDoUpdate({
          target: [threadTitles.userId, threadTitles.sessionId],
          set: {
            title: row.title,
            author: row.author,
            createdAt: row.createdAt,
          },
        })
        .run()
    },
    threadTitle(userId: string, sessionId: string) {
      return (
        orm
          .select()
          .from(threadTitles)
          .where(
            and(
              eq(threadTitles.userId, userId),
              eq(threadTitles.sessionId, sessionId),
            ),
          )
          .get() ?? null
      )
    },
    clearThreadTitle(userId: string, sessionId: string) {
      orm
        .delete(threadTitles)
        .where(
          and(
            eq(threadTitles.userId, userId),
            eq(threadTitles.sessionId, sessionId),
          ),
        )
        .run()
    },
    setThreadModel(row: ThreadModel) {
      // The agent is present-set/omitted-keep: a caller that saves only the
      // model halves (the dashboard pickers) must not drop a stored binding.
      const set: Partial<typeof threadModels.$inferInsert> = {
        providerId: row.providerId,
        modelId: row.modelId,
        effort: row.effort,
      }
      if (row.agent !== undefined) set.agent = row.agent
      orm
        .insert(threadModels)
        .values({ ...row, agent: row.agent ?? null })
        .onConflictDoUpdate({
          target: [threadModels.userId, threadModels.sessionId],
          set,
        })
        .run()
    },
    threadModel(userId: string, sessionId: string) {
      return (
        orm
          .select()
          .from(threadModels)
          .where(
            and(
              eq(threadModels.userId, userId),
              eq(threadModels.sessionId, sessionId),
            ),
          )
          .get() ?? null
      )
    },
    threadModels(userId: string) {
      return orm
        .select()
        .from(threadModels)
        .where(eq(threadModels.userId, userId))
        .all()
    },
    clearThreadModel(userId: string, sessionId: string) {
      orm
        .delete(threadModels)
        .where(
          and(
            eq(threadModels.userId, userId),
            eq(threadModels.sessionId, sessionId),
          ),
        )
        .run()
    },
    pendingSkills(userId: string, scope?: string): PendingSkillRow[] {
      return orm
        .select()
        .from(pendingSkills)
        .where(
          scope
            ? and(
                eq(pendingSkills.userId, userId),
                eq(pendingSkills.scope, scope),
              )
            : eq(pendingSkills.userId, userId),
        )
        .all() as PendingSkillRow[]
    },
    pendingSkillsByScope(scope: string): PendingSkillRow[] {
      return orm
        .select()
        .from(pendingSkills)
        .where(eq(pendingSkills.scope, scope))
        .all() as PendingSkillRow[]
    },
    pendingSkillUserIds(): string[] {
      return orm
        .selectDistinct({ userId: pendingSkills.userId })
        .from(pendingSkills)
        .all()
        .map((row) => row.userId)
    },
    pendingSkill(
      userId: string,
      name: string,
      scope = "personal",
    ): PendingSkillRow | null {
      return (orm
        .select()
        .from(pendingSkills)
        .where(
          and(
            eq(pendingSkills.userId, userId),
            eq(pendingSkills.scope, scope),
            eq(pendingSkills.name, name),
          ),
        )
        .get() ?? null) as PendingSkillRow | null
    },
    setPendingSkill(row: PendingSkillRow) {
      const normalized = { ...row, scope: row.scope ?? "personal" }
      orm
        .insert(pendingSkills)
        .values(normalized)
        .onConflictDoUpdate({
          target: [
            pendingSkills.userId,
            pendingSkills.scope,
            pendingSkills.name,
          ],
          set: {
            previousName: normalized.previousName,
            description: normalized.description,
            body: normalized.body,
            attempts: normalized.attempts,
            lastError: normalized.lastError,
            updatedAt: normalized.updatedAt,
          },
        })
        .run()
    },
    deletePendingSkill(userId: string, name: string, scope = "personal") {
      orm
        .delete(pendingSkills)
        .where(
          and(
            eq(pendingSkills.userId, userId),
            eq(pendingSkills.scope, scope),
            eq(pendingSkills.name, name),
          ),
        )
        .run()
    },
    deletePendingSkillRevision(row: PendingSkillRow) {
      const scope = row.scope ?? "personal"
      return (
        orm
          .delete(pendingSkills)
          .where(
            and(
              eq(pendingSkills.userId, row.userId),
              eq(pendingSkills.scope, scope),
              eq(pendingSkills.name, row.name),
              eq(pendingSkills.updatedAt, row.updatedAt),
              eq(pendingSkills.body, row.body),
              eq(pendingSkills.description, row.description),
              eq(pendingSkills.previousName, row.previousName),
            ),
          )
          .returning({ name: pendingSkills.name })
          .all().length > 0
      )
    },
    updatePendingSkillAttempt(row: PendingSkillRow, lastError: string) {
      const scope = row.scope ?? "personal"
      return (
        orm
          .update(pendingSkills)
          .set({ attempts: row.attempts + 1, lastError })
          .where(
            and(
              eq(pendingSkills.userId, row.userId),
              eq(pendingSkills.scope, scope),
              eq(pendingSkills.name, row.name),
              eq(pendingSkills.updatedAt, row.updatedAt),
              eq(pendingSkills.body, row.body),
              eq(pendingSkills.description, row.description),
              eq(pendingSkills.previousName, row.previousName),
            ),
          )
          .returning({ name: pendingSkills.name })
          .all().length > 0
      )
    },
    listVikingProjects(includeArchived = false): VikingProjectRow[] {
      const query = orm.select().from(vikingProjects)
      return (
        includeArchived
          ? query.orderBy(desc(vikingProjects.updatedAt)).all()
          : query
              .where(isNull(vikingProjects.archivedAt))
              .orderBy(desc(vikingProjects.updatedAt))
              .all()
      ) as VikingProjectRow[]
    },
    vikingProjectById(id: string): VikingProjectRow | null {
      return (orm
        .select()
        .from(vikingProjects)
        .where(eq(vikingProjects.id, id))
        .get() ?? null) as VikingProjectRow | null
    },
    vikingProjectBySlug(slug: string): VikingProjectRow | null {
      return (orm
        .select()
        .from(vikingProjects)
        .where(eq(vikingProjects.slug, slug))
        .get() ?? null) as VikingProjectRow | null
    },
    vikingProjectByAccount(accountId: string): VikingProjectRow | null {
      return (orm
        .select()
        .from(vikingProjects)
        .where(eq(vikingProjects.accountId, accountId))
        .get() ?? null) as VikingProjectRow | null
    },
    createVikingProject(row: VikingProjectRow): VikingProjectRow {
      orm.insert(vikingProjects).values(row).run()
      return row
    },
    updateVikingProject(
      id: string,
      patch: Partial<
        Pick<
          VikingProjectRow,
          "name" | "description" | "visibility" | "updatedAt" | "archivedAt"
        >
      >,
    ): VikingProjectRow | null {
      const updated = orm
        .update(vikingProjects)
        .set(patch)
        .where(eq(vikingProjects.id, id))
        .returning()
        .get()
      return (updated ?? null) as VikingProjectRow | null
    },
    deleteVikingProject(id: string): boolean {
      return orm.transaction((tx) => {
        const existing = tx
          .select({ slug: vikingProjects.slug })
          .from(vikingProjects)
          .where(eq(vikingProjects.id, id))
          .get()
        if (existing?.slug) {
          tx.delete(pendingSkills)
            .where(eq(pendingSkills.scope, `project:${existing.slug}`))
            .run()
        }
        tx.delete(threadVikingProjects)
          .where(eq(threadVikingProjects.projectId, id))
          .run()
        // A folder keeps existing without its project reference.
        tx.update(threadDirs)
          .set({ projectId: null })
          .where(eq(threadDirs.projectId, id))
          .run()
        const now = Date.now()
        tx.update(threadDrafts)
          .set({
            projectId: null,
            version: sql`${threadDrafts.version} + 1`,
            updatedAt: sql`MAX(${now}, ${threadDrafts.updatedAt} + 1)`,
          })
          .where(
            and(
              existing?.slug
                ? or(
                    eq(threadDrafts.projectId, id),
                    eq(threadDrafts.projectId, existing.slug),
                  )
                : eq(threadDrafts.projectId, id),
              isNull(threadDrafts.deletedAt),
            ),
          )
          .run()
        tx.update(threadDrafts)
          .set({ deletedAt: threadDrafts.updatedAt })
          .where(
            and(
              isNull(threadDrafts.deletedAt),
              sql`TRIM(${threadDrafts.text}) = ''`,
              eq(threadDrafts.personaId, "assistant"),
              isNull(threadDrafts.dirId),
              isNull(threadDrafts.projectId),
              eq(threadDrafts.unlimitedSteps, false),
              isNull(threadDrafts.sandboxProfile),
              isNull(threadDrafts.modelKey),
              isNull(threadDrafts.effort),
            ),
          )
          .run()
        tx.delete(vikingProjectMembers)
          .where(eq(vikingProjectMembers.projectId, id))
          .run()
        const deleted = tx
          .delete(vikingProjects)
          .where(eq(vikingProjects.id, id))
          .returning({ id: vikingProjects.id })
          .all()
        return deleted.length > 0
      })
    },
    vikingProjectMembers(projectId: string): VikingProjectMemberRow[] {
      return orm
        .select()
        .from(vikingProjectMembers)
        .where(eq(vikingProjectMembers.projectId, projectId))
        .orderBy(asc(vikingProjectMembers.addedAt))
        .all() as VikingProjectMemberRow[]
    },
    userVikingProjectMemberships(userId: string): VikingProjectMemberRow[] {
      return orm
        .select()
        .from(vikingProjectMembers)
        .where(eq(vikingProjectMembers.userId, userId))
        .all() as VikingProjectMemberRow[]
    },
    vikingProjectMember(
      projectId: string,
      userId: string,
    ): VikingProjectMemberRow | null {
      return (orm
        .select()
        .from(vikingProjectMembers)
        .where(
          and(
            eq(vikingProjectMembers.projectId, projectId),
            eq(vikingProjectMembers.userId, userId),
          ),
        )
        .get() ?? null) as VikingProjectMemberRow | null
    },
    setVikingProjectMember(row: VikingProjectMemberRow) {
      orm
        .insert(vikingProjectMembers)
        .values(row)
        .onConflictDoUpdate({
          target: [vikingProjectMembers.projectId, vikingProjectMembers.userId],
          set: {
            role: row.role,
            addedBy: row.addedBy,
            addedAt: row.addedAt,
          },
        })
        .run()
    },
    removeVikingProjectMember(projectId: string, userId: string): boolean {
      return (
        orm
          .delete(vikingProjectMembers)
          .where(
            and(
              eq(vikingProjectMembers.projectId, projectId),
              eq(vikingProjectMembers.userId, userId),
            ),
          )
          .returning({ userId: vikingProjectMembers.userId })
          .all().length > 0
      )
    },
    threadVikingProject(
      userId: string,
      sessionId: string,
    ): ThreadVikingProjectRow | null {
      return (orm
        .select()
        .from(threadVikingProjects)
        .where(
          and(
            eq(threadVikingProjects.userId, userId),
            eq(threadVikingProjects.sessionId, sessionId),
          ),
        )
        .get() ?? null) as ThreadVikingProjectRow | null
    },
    setThreadVikingProject(
      userId: string,
      sessionId: string,
      projectId: string,
    ) {
      orm
        .insert(threadVikingProjects)
        .values({ userId, sessionId, projectId })
        .onConflictDoUpdate({
          target: [threadVikingProjects.userId, threadVikingProjects.sessionId],
          set: { projectId },
        })
        .run()
    },
    userThreadVikingProjects(userId: string): ThreadVikingProjectRow[] {
      return orm
        .select()
        .from(threadVikingProjects)
        .where(eq(threadVikingProjects.userId, userId))
        .all() as ThreadVikingProjectRow[]
    },
    clearThreadVikingProject(userId: string, sessionId: string) {
      orm
        .delete(threadVikingProjects)
        .where(
          and(
            eq(threadVikingProjects.userId, userId),
            eq(threadVikingProjects.sessionId, sessionId),
          ),
        )
        .run()
    },
    sandboxProfiles(userId: string): SandboxProfileRow[] {
      return orm
        .select()
        .from(sandboxProfiles)
        .where(eq(sandboxProfiles.userId, userId))
        .all()
    },
    sandboxProfileByName(userId: string, name: string) {
      return (
        orm
          .select()
          .from(sandboxProfiles)
          .where(
            and(
              eq(sandboxProfiles.userId, userId),
              eq(sandboxProfiles.name, name),
            ),
          )
          .get() ?? null
      )
    },
    saveSandboxProfile(row: SandboxProfileRow) {
      orm
        .insert(sandboxProfiles)
        .values(row)
        .onConflictDoUpdate({
          target: sandboxProfiles.id,
          set: {
            name: row.name,
            profile: row.profile,
            updatedAt: row.updatedAt,
          },
        })
        .run()
    },
    deleteSandboxProfile(userId: string, id: string) {
      orm.transaction((tx) => {
        const existing = tx
          .select({ name: sandboxProfiles.name })
          .from(sandboxProfiles)
          .where(
            and(
              eq(sandboxProfiles.userId, userId),
              eq(sandboxProfiles.id, id),
            ),
          )
          .get()
        if (existing?.name) {
          const now = Date.now()
          tx.update(threadDrafts)
            .set({
              sandboxProfile: null,
              version: sql`${threadDrafts.version} + 1`,
              updatedAt: sql`MAX(${now}, ${threadDrafts.updatedAt} + 1)`,
            })
            .where(
              and(
                eq(threadDrafts.userId, userId),
                eq(threadDrafts.sandboxProfile, existing.name),
                isNull(threadDrafts.deletedAt),
              ),
            )
            .run()
          tx.update(threadDrafts)
            .set({ deletedAt: threadDrafts.updatedAt })
            .where(
              and(
                eq(threadDrafts.userId, userId),
                isNull(threadDrafts.deletedAt),
                sql`TRIM(${threadDrafts.text}) = ''`,
                eq(threadDrafts.personaId, "assistant"),
                isNull(threadDrafts.dirId),
                isNull(threadDrafts.projectId),
                eq(threadDrafts.unlimitedSteps, false),
                isNull(threadDrafts.sandboxProfile),
                isNull(threadDrafts.modelKey),
                isNull(threadDrafts.effort),
              ),
            )
            .run()
        }
        tx.delete(sandboxProfiles)
          .where(
            and(eq(sandboxProfiles.userId, userId), eq(sandboxProfiles.id, id)),
          )
          .run()
      })
    },
    createSandboxThread(row: SandboxThreadRow) {
      orm.insert(sandboxThreads).values(row).run()
    },
    sandboxThread(userId: string, id: string) {
      return (orm
        .select()
        .from(sandboxThreads)
        .where(
          and(eq(sandboxThreads.userId, userId), eq(sandboxThreads.id, id)),
        )
        .get() ?? null) as SandboxThreadRow | null
    },
    // One indexed lookup across the snapshot, including stopped sandboxes.
    containsSandboxSession(ids: string[]) {
      return !!sqlite.query(
        "SELECT 1 FROM sandbox_threads WHERE session_id IN (SELECT value FROM json_each(?)) LIMIT 1",
      ).get(JSON.stringify(ids))
    },
    sandboxBySession(sessionId: string) {
      return (orm
        .select()
        .from(sandboxThreads)
        .where(eq(sandboxThreads.sessionId, sessionId))
        .get() ?? null) as SandboxThreadRow | null
    },
    sandboxByTokenHash(tokenHash: string) {
      return (orm
        .select()
        .from(sandboxThreads)
        .where(eq(sandboxThreads.tokenHash, tokenHash))
        .get() ?? null) as SandboxThreadRow | null
    },
    liveSandboxes(userId?: string): SandboxThreadRow[] {
      const live = inArray(sandboxThreads.state, ["starting", "running"])
      // The instance sweep can scan the narrow (user_id, state) index
      // and only read profile snapshots for matching rowids.
      const filter =
        userId === undefined
          ? inArray(
              sql`rowid`,
              orm
                .select({ rowid: sql<number>`rowid` })
                .from(sandboxThreads)
                .where(live),
            )
          : and(eq(sandboxThreads.userId, userId), live)
      return orm
        .select()
        .from(sandboxThreads)
        .where(filter)
        .all() as SandboxThreadRow[]
    },
    updateSandboxThread(
      id: string,
      patch: Partial<
        Pick<
          SandboxThreadRow,
          "sessionId" | "state" | "expiresAt" | "lastActiveAt"
        >
      >,
    ) {
      orm
        .update(sandboxThreads)
        .set(patch)
        .where(eq(sandboxThreads.id, id))
        .run()
    },
    enqueueThreadMessage(
      row: Omit<ThreadQueueItem, "seq" | "meta"> & { meta?: string | null },
    ) {
      const tail = orm
        .select({ seq: threadQueue.seq })
        .from(threadQueue)
        .where(
          and(
            eq(threadQueue.userId, row.userId),
            eq(threadQueue.sessionId, row.sessionId),
          ),
        )
        .orderBy(desc(threadQueue.seq))
        .get()
      const stored: ThreadQueueItem = {
        ...row,
        meta: row.meta ?? null,
        seq: (tail?.seq ?? 0) + 1,
      }
      orm.insert(threadQueue).values(stored).run()
      return stored
    },
    threadDeletion(userId: string) {
      return orm
        .select()
        .from(threadDeletions)
        .where(eq(threadDeletions.userId, userId))
        .get()
    },
    saveThreadDeletion(job: ThreadDeletion) {
      orm
        .insert(threadDeletions)
        .values(job)
        .onConflictDoUpdate({ target: threadDeletions.userId, set: job })
        .run()
    },
    // Compare the cursor as well as the job ID. Appending while the daemon
    // is busy must not lose the tail or advance a replacement job.
    updateThreadDeletion(
      job: ThreadDeletion,
      patch: Partial<
        Pick<ThreadDeletion, "phase" | "done" | "failed" | "expiresAt">
      >,
    ) {
      return (
        orm
          .update(threadDeletions)
          .set(patch)
          .where(
            and(
              eq(threadDeletions.userId, job.userId),
              eq(threadDeletions.id, job.id),
              eq(threadDeletions.done, job.done),
              eq(threadDeletions.phase, job.phase),
            ),
          )
          .returning({ id: threadDeletions.id })
          .get() !== undefined
      )
    },
    pendingThreadDeletions() {
      return orm
        .select({ userId: threadDeletions.userId })
        .from(threadDeletions)
        .where(isNull(threadDeletions.expiresAt))
        .all()
    },
    expireThreadDeletions(now: number) {
      orm
        .delete(threadDeletions)
        .where(lte(threadDeletions.expiresAt, now))
        .run()
    },
    clearThreadDeletion(userId: string) {
      orm
        .delete(threadDeletions)
        .where(eq(threadDeletions.userId, userId))
        .run()
    },
    // Busy checks and sleeping desktops need no attachment data.
    threadQueueHeadId(userId: string, sessionId: string) {
      return (
        orm
          .select({ id: threadQueue.id })
          .from(threadQueue)
          .where(
            and(
              eq(threadQueue.userId, userId),
              eq(threadQueue.sessionId, sessionId),
            ),
          )
          .orderBy(asc(threadQueue.seq))
          .limit(1)
          .get()?.id ?? null
      )
    },
    threadQueueAdmission(userId: string, sessionId: string) {
      const messages = and(
        eq(threadQueue.userId, userId),
        eq(threadQueue.sessionId, sessionId),
        isNull(threadQueue.meta),
      )
      const size =
        orm.select({ n: count() }).from(threadQueue).where(messages).get()?.n ??
        0
      const tail = size
        ? orm
            .select({
              id: threadQueue.id,
              text: threadQueue.text,
              createdAt: threadQueue.createdAt,
              // Queue writes always serialize the empty file list as [].
              emptyFiles: sql<number>`${threadQueue.files} = '[]'`,
            })
            .from(threadQueue)
            .where(messages)
            .orderBy(desc(threadQueue.seq))
            .limit(1)
            .get()
        : undefined
      return { size, tail }
    },
    threadQueue(
      userId: string,
      sessionId: string,
      opts?: { internalOnly: true },
    ) {
      return orm
        .select()
        .from(threadQueue)
        .where(
          and(
            eq(threadQueue.userId, userId),
            eq(threadQueue.sessionId, sessionId),
            opts?.internalOnly ? isNotNull(threadQueue.meta) : undefined,
          ),
        )
        .orderBy(asc(threadQueue.seq))
        .all()
    },
    threadQueueItemInfo(userId: string, id: string) {
      return (
        orm
          .select({
            sessionId: threadQueue.sessionId,
            seq: threadQueue.seq,
            meta: threadQueue.meta,
          })
          .from(threadQueue)
          .where(and(eq(threadQueue.userId, userId), eq(threadQueue.id, id)))
          .get() ?? null
      )
    },
    threadQueueItem(userId: string, id: string) {
      return (
        orm
          .select()
          .from(threadQueue)
          .where(and(eq(threadQueue.userId, userId), eq(threadQueue.id, id)))
          .get() ?? null
      )
    },
    updateThreadQueueItem(
      userId: string,
      id: string,
      patch: { text: string; files: string },
    ) {
      orm
        .update(threadQueue)
        .set({ text: patch.text, files: patch.files })
        .where(and(eq(threadQueue.userId, userId), eq(threadQueue.id, id)))
        .run()
      return this.threadQueueItem(userId, id)
    },
    // An HTTP response acknowledges the submitted contents, even if
    // another item was promoted while the request was in flight.
    acknowledgeThreadQueueItem(row: ThreadQueueItem) {
      orm
        .delete(threadQueue)
        .where(
          and(
            eq(threadQueue.userId, row.userId),
            eq(threadQueue.sessionId, row.sessionId),
            eq(threadQueue.id, row.id),
            eq(threadQueue.text, row.text),
            eq(threadQueue.files, row.files),
          ),
        )
        .run()
    },
    deleteThreadQueueItem(userId: string, id: string) {
      orm
        .delete(threadQueue)
        .where(and(eq(threadQueue.userId, userId), eq(threadQueue.id, id)))
        .run()
    },
    promoteThreadQueueItem(userId: string, id: string) {
      const item = this.threadQueueItemInfo(userId, id)
      if (!item) return
      const head = orm
        .select({ seq: threadQueue.seq })
        .from(threadQueue)
        .where(
          and(
            eq(threadQueue.userId, userId),
            eq(threadQueue.sessionId, item.sessionId),
          ),
        )
        .orderBy(asc(threadQueue.seq))
        .get()
      if (!head || head.seq === item.seq) return
      orm
        .update(threadQueue)
        .set({ seq: head.seq - 1 })
        .where(eq(threadQueue.id, id))
        .run()
    },
    /** Sessions holding at least one queued message (wake-time flush). */
    threadQueueSessions(userId: string) {
      return orm
        .selectDistinct({ sessionId: threadQueue.sessionId })
        .from(threadQueue)
        .where(eq(threadQueue.userId, userId))
        .all()
        .map((row) => row.sessionId)
    },
    /** Distinct user+session pairs holding queued messages, across all users. */
    threadQueuePairs() {
      return orm
        .selectDistinct({
          userId: threadQueue.userId,
          sessionId: threadQueue.sessionId,
        })
        .from(threadQueue)
        .all()
    },
    clearThreadQueue(userId: string, sessionId: string) {
      orm
        .delete(threadQueue)
        .where(
          and(
            eq(threadQueue.userId, userId),
            eq(threadQueue.sessionId, sessionId),
          ),
        )
        .run()
    },
    /** Newest titled threads first — the passive home/search summary source. */
    recentThreadTitles(userId: string, limit: number) {
      return orm
        .select()
        .from(threadTitles)
        .where(eq(threadTitles.userId, userId))
        .orderBy(desc(threadTitles.createdAt))
        .limit(limit)
        .all()
    },
    threadDirs(userId: string) {
      return orm
        .select()
        .from(threadDirs)
        .where(eq(threadDirs.userId, userId))
        .orderBy(threadDirs.createdAt)
        .all()
    },
    threadDirById(id: string, userId: string) {
      return (
        orm
          .select()
          .from(threadDirs)
          .where(and(eq(threadDirs.id, id), eq(threadDirs.userId, userId)))
          .get() ?? null
      )
    },
    threadDirByName(userId: string, name: string) {
      const wanted = name.toLowerCase()
      return (
        orm
          .select()
          .from(threadDirs)
          .where(eq(threadDirs.userId, userId))
          .all()
          .find((row) => row.name.toLowerCase() === wanted) ?? null
      )
    },
    createThreadDir(row: ThreadDir) {
      orm.insert(threadDirs).values(row).run()
    },
    renameThreadDir(id: string, userId: string, name: string) {
      if (!this.threadDirById(id, userId)) return null
      orm
        .update(threadDirs)
        .set({ name })
        .where(and(eq(threadDirs.id, id), eq(threadDirs.userId, userId)))
        .run()
      return this.threadDirById(id, userId)
    },
    setThreadDirProject(id: string, userId: string, projectId: string | null) {
      if (!this.threadDirById(id, userId)) return null
      orm
        .update(threadDirs)
        .set({ projectId })
        .where(and(eq(threadDirs.id, id), eq(threadDirs.userId, userId)))
        .run()
      return this.threadDirById(id, userId)
    },
    deleteThreadDir(id: string, userId: string) {
      if (!this.threadDirById(id, userId)) return false
      const now = Date.now()
      orm.transaction((tx) => {
        tx.delete(threadDirAssignments)
          .where(
            and(
              eq(threadDirAssignments.userId, userId),
              eq(threadDirAssignments.dirId, id),
            ),
          )
          .run()
        tx.update(threadDrafts)
          .set({
            dirId: null,
            version: sql`${threadDrafts.version} + 1`,
            updatedAt: sql`MAX(${now}, ${threadDrafts.updatedAt} + 1)`,
          })
          .where(
            and(
              eq(threadDrafts.userId, userId),
              eq(threadDrafts.dirId, id),
              isNull(threadDrafts.deletedAt),
            ),
          )
          .run()
        tx.update(threadDrafts)
          .set({ deletedAt: threadDrafts.updatedAt })
          .where(
            and(
              eq(threadDrafts.userId, userId),
              isNull(threadDrafts.deletedAt),
              sql`TRIM(${threadDrafts.text}) = ''`,
              eq(threadDrafts.personaId, "assistant"),
              isNull(threadDrafts.dirId),
              isNull(threadDrafts.projectId),
              eq(threadDrafts.unlimitedSteps, false),
              isNull(threadDrafts.sandboxProfile),
              isNull(threadDrafts.modelKey),
              isNull(threadDrafts.effort),
            ),
          )
          .run()
        tx.delete(threadDirs)
          .where(and(eq(threadDirs.id, id), eq(threadDirs.userId, userId)))
          .run()
      })
      return true
    },
    threadDrafts(
      userId: string,
      opts?: { since?: number; now?: number },
    ): {
      drafts: ThreadDraftRow[]
      deleted: ThreadDraftTombstone[]
      full: boolean
    } {
      const now = opts?.now ?? Date.now()
      const cutoff = now - THREAD_DRAFT_TOMBSTONE_TTL_MS
      orm
        .delete(threadDrafts)
        .where(
          and(
            eq(threadDrafts.userId, userId),
            isNotNull(threadDrafts.deletedAt),
            lt(threadDrafts.deletedAt, cutoff),
          ),
        )
        .run()
      const since =
        typeof opts?.since === "number" && Number.isFinite(opts.since)
          ? opts.since
          : undefined
      let needsFull = since === undefined || since < cutoff
      if (!needsFull && since !== undefined) {
        const tombStats = orm
          .select({
            n: count(),
            oldest: sql<number | null>`MIN(${threadDrafts.deletedAt})`,
          })
          .from(threadDrafts)
          .where(
            and(
              eq(threadDrafts.userId, userId),
              isNotNull(threadDrafts.deletedAt),
            ),
          )
          .get()
        if (
          tombStats &&
          tombStats.n >= THREAD_DRAFT_MAX_TOMBSTONES &&
          tombStats.oldest !== null &&
          since < tombStats.oldest
        ) {
          needsFull = true
        }
      }
      if (needsFull || since === undefined) {
        const rows = orm
          .select()
          .from(threadDrafts)
          .where(
            and(
              eq(threadDrafts.userId, userId),
              isNull(threadDrafts.deletedAt),
            ),
          )
          .orderBy(desc(threadDrafts.updatedAt), desc(threadDrafts.createdAt))
          .limit(THREAD_DRAFTS_MAX_PER_USER)
          .all()
        return {
          drafts: rows.map((row) => ({
            ...row,
            unlimitedSteps: Boolean(row.unlimitedSteps),
          })),
          deleted: [],
          full: true,
        }
      }
      const rows = orm
        .select()
        .from(threadDrafts)
        .where(
          and(
            eq(threadDrafts.userId, userId),
            gte(threadDrafts.updatedAt, since),
          ),
        )
        .orderBy(desc(threadDrafts.updatedAt), desc(threadDrafts.createdAt))
        .limit(THREAD_DRAFTS_MAX_PER_USER + THREAD_DRAFT_MAX_TOMBSTONES)
        .all()
      const drafts: ThreadDraftRow[] = []
      const deleted: ThreadDraftTombstone[] = []
      for (const row of rows) {
        if (row.deletedAt !== null) {
          deleted.push({
            id: row.id,
            version: row.version,
            deletedAt: row.deletedAt,
          })
        } else {
          drafts.push({
            ...row,
            unlimitedSteps: Boolean(row.unlimitedSteps),
          })
        }
      }
      return { drafts, deleted, full: false }
    },
    threadDraftById(
      userId: string,
      id: string,
      includeDeleted = false,
    ): ThreadDraftRow | null {
      const row = orm
        .select()
        .from(threadDrafts)
        .where(
          includeDeleted
            ? and(eq(threadDrafts.userId, userId), eq(threadDrafts.id, id))
            : and(
                eq(threadDrafts.userId, userId),
                eq(threadDrafts.id, id),
                isNull(threadDrafts.deletedAt),
              ),
        )
        .get()
      return row ? { ...row, unlimitedSteps: Boolean(row.unlimitedSteps) } : null
    },
    threadDraftUsersForProject(projectId: string, slug?: string | null): string[] {
      const rows = orm
        .selectDistinct({ userId: threadDrafts.userId })
        .from(threadDrafts)
        .where(
          and(
            slug
              ? or(
                  eq(threadDrafts.projectId, projectId),
                  eq(threadDrafts.projectId, slug),
                )
              : eq(threadDrafts.projectId, projectId),
            isNull(threadDrafts.deletedAt),
          ),
        )
        .all()
      return rows.map((row) => row.userId)
    },
    upsertThreadDraft(
      userId: string,
      input: ThreadDraftUpsertInput,
    ): ThreadDraftUpsertResult {
      const now = input.now ?? Date.now()
      return orm.transaction((tx): ThreadDraftUpsertResult => {
        const existing = tx
          .select()
          .from(threadDrafts)
          .where(
            and(eq(threadDrafts.userId, userId), eq(threadDrafts.id, input.id)),
          )
          .get()
        if (existing) {
          // A tombstoned (sent or discarded) draft ID is permanently dead and
          // must never be resurrected by a racing or stale WS upsert.
          if (existing.deletedAt !== null) {
            return {
              status: "conflict",
              draft: {
                ...existing,
                unlimitedSteps: Boolean(existing.unlimitedSteps),
              },
            }
          }
          if (
            input.baseVersion != null &&
            existing.version !== input.baseVersion
          ) {
            return {
              status: "conflict",
              draft: {
                ...existing,
                unlimitedSteps: Boolean(existing.unlimitedSteps),
              },
            }
          }
          const nextVersion = existing.version + 1
          const nextUpdated = Math.max(now, existing.updatedAt + 1)
          tx.update(threadDrafts)
            .set({
              text: input.text,
              personaId: input.personaId || "assistant",
              dirId: input.dirId,
              projectId: input.projectId,
              unlimitedSteps: input.unlimitedSteps,
              sandboxProfile: input.sandboxProfile,
              modelKey: input.modelKey,
              effort: input.effort,
              version: nextVersion,
              updatedAt: nextUpdated,
              deletedAt: null,
            })
            .where(
              and(
                eq(threadDrafts.userId, userId),
                eq(threadDrafts.id, input.id),
              ),
            )
            .run()
          return {
            status: "ok",
            draft: {
              userId,
              id: input.id,
              text: input.text,
              personaId: input.personaId || "assistant",
              dirId: input.dirId,
              projectId: input.projectId,
              unlimitedSteps: input.unlimitedSteps,
              sandboxProfile: input.sandboxProfile,
              modelKey: input.modelKey,
              effort: input.effort,
              version: nextVersion,
              createdAt: existing.createdAt,
              updatedAt: nextUpdated,
              deletedAt: null,
            },
          }
        }
        const activeCount =
          tx
            .select({ n: count() })
            .from(threadDrafts)
            .where(
              and(
                eq(threadDrafts.userId, userId),
                isNull(threadDrafts.deletedAt),
              ),
            )
            .get()?.n ?? 0
        if (activeCount >= THREAD_DRAFTS_MAX_PER_USER) {
          return { status: "limit" }
        }
        const row: ThreadDraftRow = {
          userId,
          id: input.id,
          text: input.text,
          personaId: input.personaId || "assistant",
          dirId: input.dirId,
          projectId: input.projectId,
          unlimitedSteps: input.unlimitedSteps,
          sandboxProfile: input.sandboxProfile,
          modelKey: input.modelKey,
          effort: input.effort,
          version: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        }
        tx.insert(threadDrafts).values(row).run()
        return { status: "ok", draft: row }
      })
    },
    deleteThreadDraft(
      userId: string,
      id: string,
      now = Date.now(),
      opts?: { createTombstoneIfMissing?: boolean; baseVersion?: number | null },
    ): ThreadDraftDeleteResult {
      return orm.transaction((tx): ThreadDraftDeleteResult => {
        const pruneTombstones = () => {
          const cutoff = now - THREAD_DRAFT_TOMBSTONE_TTL_MS
          tx.delete(threadDrafts)
            .where(
              and(
                eq(threadDrafts.userId, userId),
                isNotNull(threadDrafts.deletedAt),
                lt(threadDrafts.deletedAt, cutoff),
              ),
            )
            .run()
          const excess = tx
            .select({ id: threadDrafts.id })
            .from(threadDrafts)
            .where(
              and(
                eq(threadDrafts.userId, userId),
                isNotNull(threadDrafts.deletedAt),
              ),
            )
            .orderBy(desc(threadDrafts.deletedAt))
            .limit(1000)
            .offset(THREAD_DRAFT_MAX_TOMBSTONES)
            .all()
          if (excess.length > 0) {
            tx.delete(threadDrafts)
              .where(
                and(
                  eq(threadDrafts.userId, userId),
                  inArray(
                    threadDrafts.id,
                    excess.map((row) => row.id),
                  ),
                ),
              )
              .run()
          }
        }
        const existing = tx
          .select()
          .from(threadDrafts)
          .where(
            and(eq(threadDrafts.userId, userId), eq(threadDrafts.id, id)),
          )
          .get()
        if (!existing) {
          if (!opts?.createTombstoneIfMissing) return { status: "missing" }
          tx.insert(threadDrafts)
            .values({
              userId,
              id,
              text: "",
              personaId: "assistant",
              dirId: null,
              projectId: null,
              unlimitedSteps: false,
              sandboxProfile: null,
              modelKey: null,
              effort: null,
              version: 1,
              createdAt: now,
              updatedAt: now,
              deletedAt: now,
            })
            .run()
          pruneTombstones()
          return {
            status: "deleted",
            tombstone: { id, version: 1, deletedAt: now },
          }
        }
        if (existing.deletedAt !== null) {
          return {
            status: "deleted",
            tombstone: {
              id: existing.id,
              version: existing.version,
              deletedAt: existing.deletedAt,
            },
          }
        }
        if (
          opts?.baseVersion != null &&
          existing.version !== opts.baseVersion
        ) {
          return {
            status: "conflict",
            draft: {
              ...existing,
              unlimitedSteps: Boolean(existing.unlimitedSteps),
            },
          }
        }
        const nextVersion = existing.version + 1
        const deletedAt = Math.max(now, existing.updatedAt + 1)
        tx.update(threadDrafts)
          .set({
            text: "",
            personaId: "assistant",
            dirId: null,
            projectId: null,
            unlimitedSteps: false,
            sandboxProfile: null,
            modelKey: null,
            effort: null,
            version: nextVersion,
            updatedAt: deletedAt,
            deletedAt,
          })
          .where(and(eq(threadDrafts.userId, userId), eq(threadDrafts.id, id)))
          .run()
        pruneTombstones()
        return {
          status: "deleted",
          tombstone: { id, version: nextVersion, deletedAt },
        }
      })
    },
    setThreadDir(userId: string, sessionId: string, dirId: string | null) {
      if (dirId === null) {
        orm
          .delete(threadDirAssignments)
          .where(
            and(
              eq(threadDirAssignments.userId, userId),
              eq(threadDirAssignments.sessionId, sessionId),
            ),
          )
          .run()
        return
      }
      orm
        .insert(threadDirAssignments)
        .values({ userId, sessionId, dirId })
        .onConflictDoUpdate({
          target: [threadDirAssignments.userId, threadDirAssignments.sessionId],
          set: { dirId },
        })
        .run()
    },
    threadDirAssignments(userId: string) {
      return orm
        .select()
        .from(threadDirAssignments)
        .where(eq(threadDirAssignments.userId, userId))
        .all()
    },
    threadDirAssignment(userId: string, sessionId: string) {
      return (
        orm
          .select()
          .from(threadDirAssignments)
          .where(
            and(
              eq(threadDirAssignments.userId, userId),
              eq(threadDirAssignments.sessionId, sessionId),
            ),
          )
          .get() ?? null
      )
    },
    clearThreadDir(userId: string, sessionId: string) {
      orm
        .delete(threadDirAssignments)
        .where(
          and(
            eq(threadDirAssignments.userId, userId),
            eq(threadDirAssignments.sessionId, sessionId),
          ),
        )
        .run()
    },
    catalogDirs(userId: string, kind: CatalogKind) {
      return orm
        .select()
        .from(catalogDirs)
        .where(and(eq(catalogDirs.userId, userId), eq(catalogDirs.kind, kind)))
        .orderBy(asc(catalogDirs.position), asc(catalogDirs.createdAt))
        .all()
    },
    catalogDirById(id: string, userId: string) {
      return (
        orm
          .select()
          .from(catalogDirs)
          .where(and(eq(catalogDirs.id, id), eq(catalogDirs.userId, userId)))
          .get() ?? null
      )
    },
    catalogDirByLabel(userId: string, kind: CatalogKind, label: string) {
      const wanted = label.toLowerCase()
      return (
        orm
          .select()
          .from(catalogDirs)
          .where(
            and(eq(catalogDirs.userId, userId), eq(catalogDirs.kind, kind)),
          )
          .all()
          .find((row) => row.label.toLowerCase() === wanted) ?? null
      )
    },
    createCatalogDir(row: CatalogDir) {
      orm.insert(catalogDirs).values(row).run()
    },
    renameCatalogDir(id: string, userId: string, label: string) {
      if (!this.catalogDirById(id, userId)) return null
      orm
        .update(catalogDirs)
        .set({ label })
        .where(and(eq(catalogDirs.id, id), eq(catalogDirs.userId, userId)))
        .run()
      return this.catalogDirById(id, userId)
    },
    // The client sends the full ordered id list (↑/↓ buttons, no drag lib);
    // unknown ids are ignored, known ids keep their relative order.
    reorderCatalogDirs(userId: string, kind: CatalogKind, ids: string[]) {
      const known = new Set(this.catalogDirs(userId, kind).map((d) => d.id))
      let position = 0
      for (const id of ids) {
        if (!known.has(id)) continue
        orm
          .update(catalogDirs)
          .set({ position: position++ })
          .where(and(eq(catalogDirs.id, id), eq(catalogDirs.userId, userId)))
          .run()
      }
    },
    deleteCatalogDir(id: string, userId: string) {
      if (!this.catalogDirById(id, userId)) return false
      // Membership rows go with the directory: items fall back to
      // "Sans groupe" (no row), never dangle.
      orm
        .delete(catalogDirItems)
        .where(
          and(
            eq(catalogDirItems.userId, userId),
            eq(catalogDirItems.dirId, id),
          ),
        )
        .run()
      orm
        .delete(catalogDirs)
        .where(and(eq(catalogDirs.id, id), eq(catalogDirs.userId, userId)))
        .run()
      return true
    },
    catalogDirItems(userId: string, kind: CatalogKind) {
      return orm
        .select()
        .from(catalogDirItems)
        .where(
          and(
            eq(catalogDirItems.userId, userId),
            eq(catalogDirItems.kind, kind),
          ),
        )
        .all()
    },
    setCatalogDirItem(
      userId: string,
      kind: CatalogKind,
      name: string,
      dirId: string | null,
    ) {
      if (dirId === null) {
        orm
          .delete(catalogDirItems)
          .where(
            and(
              eq(catalogDirItems.userId, userId),
              eq(catalogDirItems.kind, kind),
              eq(catalogDirItems.name, name),
            ),
          )
          .run()
        return
      }
      orm
        .insert(catalogDirItems)
        .values({ userId, kind, name, dirId })
        .onConflictDoUpdate({
          target: [
            catalogDirItems.userId,
            catalogDirItems.kind,
            catalogDirItems.name,
          ],
          set: { dirId },
        })
        .run()
    },
    // The item itself vanished (skill deleted, MCP server removed): drop its
    // membership so the directory shows no dangling name.
    removeCatalogDirItems(userId: string, kind: CatalogKind, names: string[]) {
      if (names.length === 0) return
      orm
        .delete(catalogDirItems)
        .where(
          and(
            eq(catalogDirItems.userId, userId),
            eq(catalogDirItems.kind, kind),
            inArray(catalogDirItems.name, names),
          ),
        )
        .run()
    },
    councils(userId: string) {
      return orm
        .select()
        .from(councils)
        .where(eq(councils.userId, userId))
        .orderBy(councils.createdAt)
        .all()
    },
    councilById(id: string, userId: string) {
      return (
        orm
          .select()
          .from(councils)
          .where(and(eq(councils.id, id), eq(councils.userId, userId)))
          .get() ?? null
      )
    },
    councilByName(userId: string, name: string) {
      const wanted = name.toLowerCase()
      return (
        orm
          .select()
          .from(councils)
          .where(eq(councils.userId, userId))
          .all()
          .find((row) => row.name.toLowerCase() === wanted) ?? null
      )
    },
    createCouncil(row: Council) {
      orm.insert(councils).values(row).run()
    },
    councilMembers(userId: string, councilId: string) {
      return orm
        .select()
        .from(councilMembers)
        .where(
          and(
            eq(councilMembers.userId, userId),
            eq(councilMembers.councilId, councilId),
          ),
        )
        .orderBy(councilMembers.createdAt)
        .all()
    },
    allCouncilMembers(userId: string) {
      return orm
        .select()
        .from(councilMembers)
        .where(eq(councilMembers.userId, userId))
        .all()
    },
    councilMemberBySession(userId: string, sessionId: string) {
      return (
        orm
          .select()
          .from(councilMembers)
          .where(
            and(
              eq(councilMembers.userId, userId),
              eq(councilMembers.sessionId, sessionId),
            ),
          )
          .get() ?? null
      )
    },
    setCouncilMember(row: CouncilMember) {
      orm
        .insert(councilMembers)
        .values(row)
        .onConflictDoUpdate({
          target: [councilMembers.councilId, councilMembers.sessionId],
          set: { role: row.role },
        })
        .run()
    },
    clearCouncilMember(userId: string, sessionId: string) {
      orm
        .delete(councilMembers)
        .where(
          and(
            eq(councilMembers.userId, userId),
            eq(councilMembers.sessionId, sessionId),
          ),
        )
        .run()
    },
    deleteCouncil(id: string, userId: string) {
      if (!this.councilById(id, userId)) return false
      orm
        .delete(councilMembers)
        .where(
          and(
            eq(councilMembers.userId, userId),
            eq(councilMembers.councilId, id),
          ),
        )
        .run()
      orm
        .delete(councils)
        .where(and(eq(councils.id, id), eq(councils.userId, userId)))
        .run()
      return true
    },
    pruneCouncils(userId: string, keep: number) {
      const rows = orm
        .select({ id: councils.id })
        .from(councils)
        .where(eq(councils.userId, userId))
        .orderBy(desc(councils.createdAt), desc(councils.id))
        .all()
      for (const row of rows.slice(keep)) this.deleteCouncil(row.id, userId)
    },
    createDelegationWatch(row: DelegationWatch) {
      orm.insert(delegationWatches).values(row).run()
    },
    delegationWatchesBySubject(userId: string, sessionId: string) {
      return orm
        .select()
        .from(delegationWatches)
        .where(
          and(
            eq(delegationWatches.userId, userId),
            eq(delegationWatches.subjectSessionId, sessionId),
          ),
        )
        .all()
    },
    delegationWatchesByCouncil(userId: string, councilId: string) {
      return orm
        .select()
        .from(delegationWatches)
        .where(
          and(
            eq(delegationWatches.userId, userId),
            eq(delegationWatches.councilId, councilId),
          ),
        )
        .all()
    },
    // The completion backstop must also consider watches on sleeping desktops.
    delegationRecoveryUsers() {
      return orm.selectDistinct({ userId: delegationWatches.userId })
        .from(delegationWatches)
        .where(and(isNull(delegationWatches.wokenAt), eq(delegationWatches.pending, false)))
        .all()
    },
    delegationWatchesAll(userId: string) {
      return orm
        .select()
        .from(delegationWatches)
        .where(eq(delegationWatches.userId, userId))
        .all()
    },
    delegationWatchesByCreator(userId: string, creatorSessionId: string) {
      return orm
        .select()
        .from(delegationWatches)
        .where(
          and(
            eq(delegationWatches.userId, userId),
            eq(delegationWatches.creatorSessionId, creatorSessionId),
          ),
        )
        .all()
    },
    /**
     * Moves watches to another coordinator (a thread split hands the source's
     * delegations to its branch). Wake state travels untouched: a row already
     * woken this cycle stays woken. Returns how many rows moved.
     */
    rehomeDelegationWatches(
      userId: string,
      ids: string[],
      creatorSessionId: string,
    ) {
      if (ids.length === 0) return 0
      return orm
        .update(delegationWatches)
        .set({ creatorSessionId })
        .where(
          and(
            eq(delegationWatches.userId, userId),
            inArray(delegationWatches.id, ids),
          ),
        )
        .returning({ id: delegationWatches.id })
        .all().length
    },
    pendingDelegationWatches(userId: string, creatorSessionId: string) {
      return orm
        .select()
        .from(delegationWatches)
        .where(
          and(
            eq(delegationWatches.userId, userId),
            eq(delegationWatches.creatorSessionId, creatorSessionId),
            eq(delegationWatches.pending, true),
          ),
        )
        .all()
    },
    markDelegationsWoken(userId: string, ids: string[], wokenAt: number) {
      if (ids.length === 0) return
      orm
        .update(delegationWatches)
        .set({ wokenAt, pending: false })
        .where(
          and(
            eq(delegationWatches.userId, userId),
            inArray(delegationWatches.id, ids),
          ),
        )
        .run()
    },
    markDelegationsPending(userId: string, ids: string[]) {
      if (ids.length === 0) return
      orm
        .update(delegationWatches)
        .set({ pending: true })
        .where(
          and(
            eq(delegationWatches.userId, userId),
            inArray(delegationWatches.id, ids),
          ),
        )
        .run()
    },
    rearmDelegation(userId: string, sessionId: string) {
      orm
        .update(delegationWatches)
        .set({ wokenAt: null, pending: false })
        .where(
          and(
            eq(delegationWatches.userId, userId),
            eq(delegationWatches.subjectSessionId, sessionId),
            or(
              isNotNull(delegationWatches.wokenAt),
              eq(delegationWatches.pending, true),
            ),
          ),
        )
        .run()
    },
    deleteDelegationWatches(userId: string, sessionId: string) {
      orm
        .delete(delegationWatches)
        .where(
          and(
            eq(delegationWatches.userId, userId),
            eq(delegationWatches.subjectSessionId, sessionId),
          ),
        )
        .run()
    },
    deleteDelegationWatchesByCreator(userId: string, sessionId: string) {
      orm
        .delete(delegationWatches)
        .where(
          and(
            eq(delegationWatches.userId, userId),
            eq(delegationWatches.creatorSessionId, sessionId),
          ),
        )
        .run()
    },
    // --- thread splits (the branch lineage) ---
    setThreadFork(row: ThreadFork) {
      orm
        .insert(threadForks)
        .values(row)
        .onConflictDoUpdate({
          target: [threadForks.userId, threadForks.sessionId],
          set: {
            sourceSessionId: row.sourceSessionId,
            messageId: row.messageId,
            createdAt: row.createdAt,
          },
        })
        .run()
    },
    /** Every fork row of the user, oldest first — the lineage the split walks. */
    threadForks(userId: string): ThreadFork[] {
      return (
        orm
          .select()
          .from(threadForks)
          .where(eq(threadForks.userId, userId))
          .orderBy(asc(threadForks.createdAt), asc(threadForks.sessionId))
          .all() ?? []
      )
    },
    clearThreadFork(userId: string, sessionId: string) {
      orm
        .delete(threadForks)
        .where(
          and(
            eq(threadForks.userId, userId),
            eq(threadForks.sessionId, sessionId),
          ),
        )
        .run()
    },
    createThreadRelayGrant(row: ThreadRelayGrant) {
      orm.insert(threadRelayGrants).values(row).run()
    },
    threadRelayGrants(
      userId: string,
      targetSessionId?: string,
    ): ThreadRelayGrant[] {
      return orm
        .select()
        .from(threadRelayGrants)
        .where(
          targetSessionId
            ? and(
                eq(threadRelayGrants.userId, userId),
                eq(threadRelayGrants.targetSessionId, targetSessionId),
              )
            : eq(threadRelayGrants.userId, userId),
        )
        .orderBy(desc(threadRelayGrants.createdAt), desc(threadRelayGrants.id))
        .all() as ThreadRelayGrant[]
    },
    threadRelayGrantById(userId: string, id: string): ThreadRelayGrant | null {
      return (orm
        .select()
        .from(threadRelayGrants)
        .where(
          and(
            eq(threadRelayGrants.userId, userId),
            eq(threadRelayGrants.id, id),
          ),
        )
        .get() ?? null) as ThreadRelayGrant | null
    },
    threadRelayGrantByHash(
      userId: string,
      tokenHash: string,
    ): ThreadRelayGrant | null {
      return (orm
        .select()
        .from(threadRelayGrants)
        .where(
          and(
            eq(threadRelayGrants.userId, userId),
            eq(threadRelayGrants.tokenHash, tokenHash),
          ),
        )
        .get() ?? null) as ThreadRelayGrant | null
    },
    claimThreadRelayGrant(
      userId: string,
      id: string,
      now: number,
    ): ThreadRelayGrant | null {
      return orm.transaction((tx) => {
        const row = tx
          .select()
          .from(threadRelayGrants)
          .where(
            and(
              eq(threadRelayGrants.userId, userId),
              eq(threadRelayGrants.id, id),
            ),
          )
          .get() as ThreadRelayGrant | undefined
        if (
          !row ||
          row.revokedAt !== null ||
          row.expiresAt <= now ||
          row.remainingUses <= 0
        )
          return null
        const next = {
          ...row,
          remainingUses: row.remainingUses - 1,
          lastUsedAt: now,
        }
        tx.update(threadRelayGrants)
          .set({ remainingUses: next.remainingUses, lastUsedAt: now })
          .where(
            and(
              eq(threadRelayGrants.userId, userId),
              eq(threadRelayGrants.id, id),
            ),
          )
          .run()
        return next
      })
    },
    releaseThreadRelayGrant(userId: string, id: string) {
      orm.transaction((tx) => {
        const row = tx
          .select()
          .from(threadRelayGrants)
          .where(
            and(
              eq(threadRelayGrants.userId, userId),
              eq(threadRelayGrants.id, id),
            ),
          )
          .get() as ThreadRelayGrant | undefined
        if (!row) return
        tx.update(threadRelayGrants)
          .set({ remainingUses: row.remainingUses + 1 })
          .where(
            and(
              eq(threadRelayGrants.userId, userId),
              eq(threadRelayGrants.id, id),
            ),
          )
          .run()
      })
    },
    revokeThreadRelayGrant(userId: string, id: string, now: number) {
      return orm.transaction((tx) => {
        const row = tx
          .select()
          .from(threadRelayGrants)
          .where(
            and(
              eq(threadRelayGrants.userId, userId),
              eq(threadRelayGrants.id, id),
            ),
          )
          .get() as ThreadRelayGrant | undefined
        if (!row || row.revokedAt !== null) return false
        tx.update(threadRelayGrants)
          .set({ revokedAt: now })
          .where(
            and(
              eq(threadRelayGrants.userId, userId),
              eq(threadRelayGrants.id, id),
            ),
          )
          .run()
        return true
      })
    },
    deleteThreadRelayGrantsForTarget(userId: string, targetSessionId: string) {
      orm
        .delete(threadRelayGrants)
        .where(
          and(
            eq(threadRelayGrants.userId, userId),
            eq(threadRelayGrants.targetSessionId, targetSessionId),
          ),
        )
        .run()
    },
    createCronJob(job: CronJob) {
      orm.insert(cronJobs).values(job).run()
    },
    cronJobs(userId: string) {
      return orm
        .select()
        .from(cronJobs)
        .where(eq(cronJobs.userId, userId))
        .orderBy(cronJobs.createdAt)
        .all()
        .map(mapCronJob)
    },
    cronJobById(id: string, userId: string) {
      const row = orm
        .select()
        .from(cronJobs)
        .where(and(eq(cronJobs.id, id), eq(cronJobs.userId, userId)))
        .get()
      return row ? mapCronJob(row) : null
    },
    dueCronJobs(now: number) {
      return orm
        .select()
        .from(cronJobs)
        .where(
          and(
            eq(cronJobs.enabled, true),
            isNull(cronJobs.dispatchId),
            isNotNull(cronJobs.nextRunAt),
            or(
              isNull(cronJobs.claimedDueAt),
              gt(cronJobs.nextRunAt, cronJobs.claimedDueAt),
            ),
            lte(cronJobs.nextRunAt, now),
          ),
        )
        .orderBy(cronJobs.nextRunAt)
        .all()
        .map(mapCronJob)
    },
    userIdByLlmToken(token: string) {
      const row = orm
        .select({ userId: desktops.userId })
        .from(desktops)
        .where(eq(desktops.llmToken, token))
        .get()
      return row?.userId ?? null
    },
    // Compare the complete sweep snapshot inside the same immediate write
    // transaction that advances the schedule. No external work holds the lock.
    claimCronOccurrence(job: CronJob, now: number, nextRunAt: number | null) {
      const due = job.nextRunAt
      if (
        !job.enabled ||
        due === null ||
        !Number.isSafeInteger(due) ||
        !Number.isSafeInteger(now) ||
        due > now ||
        (nextRunAt !== null &&
          (!Number.isSafeInteger(nextRunAt) || nextRunAt <= now))
      )
        return null
      return this.atomic(() => {
        const current = this.cronJobById(job.id, job.userId)
        if (
          !current ||
          !isDeepStrictEqual(current, {
            ...job,
            targetSessionId: job.targetSessionId ?? null,
          })
        )
          return null
        const dispatchId = crypto.randomUUID()
        const result = orm
          .update(cronJobs)
          .set({ claimedDueAt: due, dispatchId, nextRunAt })
          .where(
            and(
              eq(cronJobs.id, job.id),
              eq(cronJobs.userId, job.userId),
              isNull(cronJobs.dispatchId),
              or(isNull(cronJobs.claimedDueAt), lt(cronJobs.claimedDueAt, due)),
            ),
          )
          .returning({ id: cronJobs.id })
          .get()
        return result ? dispatchId : null
      })
    },
    hasCronDeliverySession(userId: string, sessionId: string) {
      return Boolean(
        orm
          .select({ id: cronJobs.id })
          .from(cronJobs)
          .where(
            and(eq(cronJobs.userId, userId), eq(cronJobs.sessionId, sessionId)),
          )
          .get(),
      )
    },
    // A scheduled claim advances the next occurrence before waking the
    // desktop. A manual run has no claim and keeps the original schedule.
    ownsCronDispatch(
      job: CronJob,
      dispatchId: string | null,
      nextRunAt: number | null,
    ) {
      const row = orm
        .select()
        .from(cronJobs)
        .where(eq(cronJobs.id, job.id))
        .get()
      return (
        !!row &&
        row.dispatchId === dispatchId &&
        (dispatchId === null || row.claimedDueAt === job.nextRunAt) &&
        isDeepStrictEqual(mapCronJob(row), {
          ...job,
          targetSessionId: job.targetSessionId ?? null,
          nextRunAt,
        })
      )
    },
    ownsDeferredPost(job: CronJob, dispatchId: string) {
      return (
        !!dispatchId &&
        job.runKind === "post" &&
        job.kind === "at" &&
        this.ownsCronDispatch(job, dispatchId, null)
      )
    },
    finishCronDispatch(job: CronJob, dispatchId: string, interrupted = false) {
      // A spent or replaced one-shot may already have removed its own row.
      orm
        .update(cronJobs)
        .set({
          dispatchId: null,
          ...(interrupted ? { lastError: interruptedDispatch } : {}),
        })
        .where(
          and(
            eq(cronJobs.id, job.id),
            eq(cronJobs.userId, job.userId),
            eq(cronJobs.dispatchId, dispatchId),
          ),
        )
        .run()
    },
    // Only the exclusive scheduler calls this at startup, never DB readers.
    recoverCronDispatches() {
      return orm
        .update(cronJobs)
        .set({ dispatchId: null, lastError: interruptedDispatch })
        .where(isNotNull(cronJobs.dispatchId))
        .returning({ id: cronJobs.id })
        .all().length
    },
    setCronNextRun(id: string, nextRunAt: number | null) {
      orm
        .update(cronJobs)
        .set({ nextRunAt: unclaimedTime(nextRunAt) })
        .where(eq(cronJobs.id, id))
        .run()
    },
    recordCronRun(id: string, error: string | null, retryAt?: number) {
      orm
        .update(cronJobs)
        .set({
          // Persist a deferred retry and its attempt count in one write.
          nextRunAt: retryAt === undefined ? undefined : unclaimedTime(retryAt),
          lastRunAt: Date.now(),
          runCount: sql`${cronJobs.runCount} + 1`,
          lastError: error,
        })
        .where(eq(cronJobs.id, id))
        .run()
    },
    setCronSession(id: string, sessionId: string) {
      orm.update(cronJobs).set({ sessionId }).where(eq(cronJobs.id, id)).run()
    },
    updateCronJob(
      id: string,
      userId: string,
      changes: {
        name?: string
        message?: string
        enabled?: boolean
        nextRunAt?: number | null
        providerId?: string | null
        modelId?: string | null
        personaId?: string | null
        runKind?: CronRunKind
        script?: string | null
        kind?: CronJob["kind"]
        cronExpr?: string | null
        everySeconds?: number | null
        atMs?: number | null
        deleteAfterRun?: boolean
      },
    ) {
      const job = this.cronJobById(id, userId)
      if (!job) return null
      orm
        .update(cronJobs)
        .set({
          name: changes.name ?? job.name,
          message: changes.message ?? job.message,
          enabled: changes.enabled ?? job.enabled,
          nextRunAt:
            changes.nextRunAt === undefined
              ? undefined
              : unclaimedTime(changes.nextRunAt),
          providerId:
            changes.providerId !== undefined
              ? changes.providerId
              : job.providerId,
          modelId:
            changes.modelId !== undefined ? changes.modelId : job.modelId,
          personaId:
            changes.personaId !== undefined ? changes.personaId : job.personaId,
          runKind: changes.runKind ?? job.runKind,
          script: changes.script !== undefined ? changes.script : job.script,
          kind: changes.kind ?? job.kind,
          cronExpr:
            changes.cronExpr !== undefined ? changes.cronExpr : job.cronExpr,
          everySeconds:
            changes.everySeconds !== undefined
              ? changes.everySeconds
              : job.everySeconds,
          atMs: changes.atMs !== undefined ? changes.atMs : job.atMs,
          deleteAfterRun:
            changes.deleteAfterRun !== undefined
              ? changes.deleteAfterRun
              : job.deleteAfterRun,
        })
        .where(eq(cronJobs.id, id))
        .run()
      return this.cronJobById(id, userId)
    },
    /**
     * Deferred thread posts (`runKind: "post"`) that target one session:
     * the one slot a member's `--at` relaunch occupies. Read rows always
     * carry `targetSessionId`; a hand-built row without one targets nothing.
     */
    postJobsForTarget(userId: string, targetSessionId: string) {
      return orm
        .select()
        .from(cronJobs)
        .where(
          and(
            eq(cronJobs.userId, userId),
            eq(cronJobs.targetSessionId, targetSessionId),
            eq(cronJobs.runKind, "post"),
          ),
        )
        .orderBy(cronJobs.createdAt)
        .all()
        .map(mapCronJob)
    },
    /** Removes every deferred post targeting one session (the member was
     * deleted, or a newer `--at` replaces it). Returns how many went. */
    deleteCronJobsForTarget(userId: string, targetSessionId: string) {
      let removed = 0
      for (const job of this.postJobsForTarget(userId, targetSessionId))
        if (this.deleteCronJob(job.id, userId)) removed++
      return removed
    },
    deleteCronJob(
      id: string,
      userId: string,
      opts: { keepNotices?: boolean } = {},
    ) {
      if (!this.cronJobById(id, userId)) return false
      orm
        .delete(cronJobs)
        .where(and(eq(cronJobs.id, id), eq(cronJobs.userId, userId)))
        .run()
      // Spent one-shots keep their results, including pending agent runs.
      if (!opts.keepNotices) {
        const runs = orm
          .select({ id: cronNotices.id })
          .from(cronNotices)
          .where(and(eq(cronNotices.jobId, id), eq(cronNotices.userId, userId)))
        orm
          .delete(agentQuestions)
          .where(
            and(
              eq(agentQuestions.source, "cron"),
              inArray(agentQuestions.runId, runs),
            ),
          )
          .run()
        orm
          .delete(cronNotices)
          .where(and(eq(cronNotices.jobId, id), eq(cronNotices.userId, userId)))
          .run()
      }
      return true
    },
    createCronNotice(notice: CronNotice) {
      orm.insert(cronNotices).values(notice).run()
    },
    hasActiveCronRun(jobId: string, userId: string) {
      return Boolean(
        orm
          .select({ id: cronNotices.id })
          .from(cronNotices)
          .where(
            and(
              eq(cronNotices.jobId, jobId),
              eq(cronNotices.userId, userId),
              isNull(cronNotices.summary),
            ),
          )
          .get(),
      )
    },
    activeGuardNotices(jobId: string, userId: string) {
      return orm
        .select()
        .from(cronNotices)
        .where(
          and(
            eq(cronNotices.jobId, jobId),
            eq(cronNotices.userId, userId),
            isNull(cronNotices.summary),
          ),
        )
        .all()
        .map(mapCronNotice)
    },
    finishGuardReview(
      noticeId: string,
      userId: string,
      question: typeof agentQuestions.$inferInsert,
    ) {
      return orm.transaction((tx) => {
        const notice = tx
          .select({ id: cronNotices.id })
          .from(cronNotices)
          .where(
            and(
              eq(cronNotices.id, noticeId),
              eq(cronNotices.userId, userId),
              isNull(cronNotices.summary),
            ),
          )
          .get()
        if (!notice) return undefined
        tx.update(cronNotices)
          .set({
            runSessionId: null,
            runContext: {
              providerId: null,
              modelId: null,
              personaId: null,
            },
          })
          .where(
            and(eq(cronNotices.id, noticeId), eq(cronNotices.userId, userId)),
          )
          .run()
        return tx
          .insert(agentQuestions)
          .values(question)
          .onConflictDoNothing()
          .returning()
          .get()
      })
    },
    retireWebsiteQuestions() {
      orm.update(agentQuestions)
        .set({ state: "failed" })
        .where(and(
          inArray(agentQuestions.state, ["pending", "answered", "sending"]),
          sql`json_type(${agentQuestions.spec}, '$.signIn') IS NOT NULL`,
        ))
        .run()
    },
    createAgentQuestion(question: typeof agentQuestions.$inferInsert) {
      return orm
        .insert(agentQuestions)
        .values(question)
        .onConflictDoNothing()
        .returning()
        .get()
    },
    latestRunQuestion(source: string, runId: string) {
      return orm
        .select()
        .from(agentQuestions)
        .where(
          and(
            eq(agentQuestions.source, source),
            eq(agentQuestions.runId, runId),
          ),
        )
        .orderBy(desc(agentQuestions.createdAt), sql`rowid desc`)
        .get()
    },
    questionInbox(userId: string, claim: boolean) {
      const now = Date.now()
      const pending = and(
        eq(agentQuestions.userId, userId),
        eq(agentQuestions.state, "pending"),
        sql`json_type(${agentQuestions.spec}, '$.signIn') IS NULL`,
        sql`${agentQuestions.expiresAt} > ${now}`,
      )
      const claimed = claim
        ? orm
            .update(agentQuestions)
            .set({ shownAt: now })
            .where(and(pending, isNull(agentQuestions.shownAt)))
            .returning({ id: agentQuestions.id })
            .all()
            .map((row) => row.id)
        : []
      const { id, label, threadId, spec, createdAt, expiresAt, source } =
        agentQuestions
      const questions = orm
        .select({
          id,
          label,
          threadId,
          spec,
          createdAt,
          expiresAt,
          source,
        })
        .from(agentQuestions)
        .where(pending)
        .orderBy(asc(createdAt))
        .all()
      return { questions, claimed }
    },
    // A request a chat thread's own agent filed through `ob-ask` (source
    // "thread"). The prompt and queue gates read one row per thread.
    threadQuestion(userId: string, threadId: string) {
      return orm
        .select()
        .from(agentQuestions)
        .where(
          and(
            eq(agentQuestions.userId, userId),
            eq(agentQuestions.source, "thread"),
            eq(agentQuestions.threadId, threadId),
          ),
        )
        .orderBy(desc(agentQuestions.createdAt), sql`rowid desc`)
        .limit(1)
        .get()
    },
    clearThreadQuestions(userId: string, threadId: string) {
      orm
        .delete(agentQuestions)
        .where(
          and(
            eq(agentQuestions.userId, userId),
            inArray(agentQuestions.source, ["thread", "display"]),
            eq(agentQuestions.threadId, threadId),
          ),
        )
        .run()
    },
    // Answered thread requests whose continuation is not yet proven
    // delivered: the drain reconciles them against the transcript.
    undeliveredThreadAnswers() {
      return orm
        .select()
        .from(agentQuestions)
        .where(
          and(
            eq(agentQuestions.source, "thread"),
            inArray(agentQuestions.state, ["answered", "sending"]),
          ),
        )
        .all()
    },
    // Thread requests still owed by the user, every user: what the
    // reminder raises again.
    pendingThreadQuestions(now = Date.now()) {
      return orm
        .select()
        .from(agentQuestions)
        .where(
          and(
            eq(agentQuestions.source, "thread"),
            eq(agentQuestions.state, "pending"),
            sql`${agentQuestions.expiresAt} > ${now}`,
          ),
        )
        .all()
    },
    // Keep answers available for approval checks and delivery. Only the
    // dashboard history uses this account's cutoff.
    clearQuestionHistory(userId: string) {
      this.setSetting(`question_history:${userId}`, String(Date.now()))
    },
    // A cleared history hides receipts but never reuses a revision number.
    nextPluginPlanVersion(userId: string, threadId: string, plugin: string) {
      const { source, runId, spec } = agentQuestions
      const row = orm
        .select({ last: sql<number | null>`max(json_extract(${spec}, '$.pluginPlan.version'))` })
        .from(agentQuestions)
        .where(and(
          eq(source, "thread"),
          eq(runId, `${userId}:${threadId}`),
          eq(agentQuestions.userId, userId),
          eq(agentQuestions.threadId, threadId),
          sql`json_extract(${spec}, '$.pluginPlan.plugin') = ${plugin}`,
        ))
        .get()
      return (row?.last ?? 0) + 1
    },
    questionHistory(userId: string, plansFor?: string) {
      const clearedAt = Number(this.getSetting(`question_history:${userId}`))
      const {
        id,
        label,
        threadId,
        spec,
        answer,
        state,
        createdAt,
        answeredAt,
      } = agentQuestions
      return orm
        .select({
          id,
          label,
          threadId,
          source: agentQuestions.source,
          // History shows receipts. Keep compiled views and field definitions
          // in the stored request without loading them for every inbox refresh.
          spec: sql`json_remove(${spec}, '$.ui')`.mapWith(spec),
          hasForm: sql`json_type(${spec}, '$.ui') = 'object'`.mapWith(Boolean),
          answer: sql<string | null>`case when json_type(${spec}, '$.ui') is null then ${answer} end`,
          state,
          createdAt,
          answeredAt,
        })
        .from(agentQuestions)
        .where(
          and(
            eq(agentQuestions.userId, userId),
            sql`json_type(${spec}, '$.signIn') IS NULL`,
            plansFor === undefined ? undefined : and(
              eq(agentQuestions.source, "thread"),
              eq(agentQuestions.runId, `${userId}:${plansFor}`),
              eq(threadId, plansFor),
              sql`json_type(${spec}, '$.pluginPlan') = 'object'`,
            ),
            sql`${agentQuestions.state} <> 'pending'`,
            // Expired requests have no answer timestamp.
            sql`coalesce(${answeredAt}, ${agentQuestions.expiresAt}) > ${clearedAt}`,
          ),
        )
        .orderBy(desc(sql`coalesce(${answeredAt}, ${agentQuestions.expiresAt})`), desc(createdAt), sql`rowid desc`)
        .limit(100)
        .all()
    },
    markQuestionsShown(userId: string, ids: string[]) {
      orm
        .update(agentQuestions)
        .set({ shownAt: Date.now() })
        .where(
          and(
            eq(agentQuestions.userId, userId),
            eq(agentQuestions.state, "pending"),
            isNull(agentQuestions.shownAt),
            inArray(agentQuestions.id, ids),
          ),
        )
        .run()
    },
    userQuestion(id: string, userId: string) {
      return orm
        .select()
        .from(agentQuestions)
        .where(
          and(eq(agentQuestions.id, id), eq(agentQuestions.userId, userId)),
        )
        .get()
    },
    answerQuestion(id: string, userId: string, answer: string | null) {
      const now = Date.now()
      return orm
        .update(agentQuestions)
        .set({
          state: answer === null ? "rejected" : "answered",
          answer,
          answeredAt: now,
        })
        .where(
          and(
            eq(agentQuestions.id, id),
            eq(agentQuestions.userId, userId),
            eq(agentQuestions.state, "pending"),
            sql`${agentQuestions.expiresAt} > ${now}`,
          ),
        )
        .returning()
        .get()
    },
    expireQuestions() {
      return orm
        .update(agentQuestions)
        .set({ state: "expired" })
        .where(
          and(
            eq(agentQuestions.state, "pending"),
            lte(agentQuestions.expiresAt, Date.now()),
          ),
        )
        .returning({ userId: agentQuestions.userId })
        .all()
    },
    // Reserve before the upstream mutation. An uncertain dispatch is
    // reconciled from its receipt in the transcript, never blindly replayed.
    transitionQuestion(
      id: string,
      from: "answered" | "sending",
      state: "sending" | "resumed" | "failed",
    ) {
      return orm
        .update(agentQuestions)
        .set({ state, ...(state === "sending" ? { sentAt: Date.now() } : {}) })
        .where(and(eq(agentQuestions.id, id), eq(agentQuestions.state, from)))
        .returning()
        .get()
    },
    updateQuestionThread(id: string, userId: string, threadId: string) {
      return orm
        .update(agentQuestions)
        .set({ threadId })
        .where(
          and(eq(agentQuestions.id, id), eq(agentQuestions.userId, userId)),
        )
        .returning()
        .get()
    },
    revertSendingQuestion(id: string, userId: string) {
      return orm
        .update(agentQuestions)
        .set({
          state: "pending",
          answer: null,
          answeredAt: null,
          sentAt: null,
        })
        .where(
          and(
            eq(agentQuestions.id, id),
            eq(agentQuestions.userId, userId),
            eq(agentQuestions.state, "sending"),
          ),
        )
        .returning()
        .get()
    },
    createProject(project: Project) {
      orm.insert(projects).values(project).run()
    },
    projects(userId: string) {
      return orm
        .select()
        .from(projects)
        .where(eq(projects.userId, userId))
        .orderBy(projects.createdAt)
        .all()
    },
    projectByName(userId: string, name: string) {
      return (
        orm
          .select()
          .from(projects)
          .where(and(eq(projects.userId, userId), eq(projects.name, name)))
          .get() ?? null
      )
    },
    projectById(id: string, userId: string) {
      return (
        orm
          .select()
          .from(projects)
          .where(and(eq(projects.id, id), eq(projects.userId, userId)))
          .get() ?? null
      )
    },
    deleteProject(id: string, userId: string) {
      return orm.transaction((tx) => {
        const existing = tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.id, id), eq(projects.userId, userId)))
          .get()
        if (!existing) return false
        const localRef = `local:${id}`
        tx.delete(threadVikingProjects)
          .where(
            and(
              eq(threadVikingProjects.userId, userId),
              eq(threadVikingProjects.projectId, localRef),
            ),
          )
          .run()
        // A folder keeps existing without its deleted local project reference.
        tx.update(threadDirs)
          .set({ projectId: null })
          .where(
            and(
              eq(threadDirs.userId, userId),
              eq(threadDirs.projectId, localRef),
            ),
          )
          .run()
        const now = Date.now()
        tx.update(threadDrafts)
          .set({
            projectId: null,
            version: sql`${threadDrafts.version} + 1`,
            updatedAt: sql`MAX(${now}, ${threadDrafts.updatedAt} + 1)`,
          })
          .where(
            and(
              eq(threadDrafts.userId, userId),
              eq(threadDrafts.projectId, localRef),
              isNull(threadDrafts.deletedAt),
            ),
          )
          .run()
        tx.update(threadDrafts)
          .set({ deletedAt: threadDrafts.updatedAt })
          .where(
            and(
              eq(threadDrafts.userId, userId),
              isNull(threadDrafts.deletedAt),
              sql`TRIM(${threadDrafts.text}) = ''`,
              eq(threadDrafts.personaId, "assistant"),
              isNull(threadDrafts.dirId),
              isNull(threadDrafts.projectId),
              eq(threadDrafts.unlimitedSteps, false),
              isNull(threadDrafts.sandboxProfile),
              isNull(threadDrafts.modelKey),
              isNull(threadDrafts.effort),
            ),
          )
          .run()
        tx.delete(projects)
          .where(and(eq(projects.id, id), eq(projects.userId, userId)))
          .run()
        return true
      })
    },
    renameProject(id: string, userId: string, name: string) {
      if (!this.projectById(id, userId)) return false
      orm
        .update(projects)
        .set({ name })
        .where(and(eq(projects.id, id), eq(projects.userId, userId)))
        .run()
      return true
    },
    pendingCronNotices() {
      return orm
        .select()
        .from(cronNotices)
        .where(isNull(cronNotices.summary))
        .all()
        .map(mapCronNotice)
    },
    cronNoticeById(id: string) {
      const row = orm
        .select()
        .from(cronNotices)
        .where(eq(cronNotices.id, id))
        .get()
      return row ? mapCronNotice(row) : null
    },
    unreadCronNotices(userId: string) {
      return orm
        .select()
        .from(cronNotices)
        .where(
          and(
            eq(cronNotices.userId, userId),
            isNotNull(cronNotices.summary),
            isNull(cronNotices.viewedAt),
          ),
        )
        .orderBy(desc(cronNotices.createdAt))
        .all()
        .map(mapCronNotice)
    },
    // One SQLite write decides which foreground dashboard gets the whole
    // batch. A pending run can predate this visit and settle much later.
    claimCronNotices(userId: string) {
      return orm
        .update(cronNotices)
        .set({ viewedAt: Date.now() })
        .where(
          and(
            eq(cronNotices.userId, userId),
            isNull(cronNotices.viewedAt),
            isNotNull(cronNotices.summary),
            sql`trim(${cronNotices.summary}, char(9, 10, 13, 32)) <> ''`,
          ),
        )
        .returning({
          id: cronNotices.id,
          jobId: cronNotices.jobId,
          jobName: cronNotices.jobName,
          summary: cronNotices.summary,
          createdAt: cronNotices.createdAt,
          deliverySessionId: cronNotices.deliverySessionId,
        })
        .all()
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    },
    recentCronNotices(userId: string, limit: number) {
      return orm
        .select()
        .from(cronNotices)
        .where(eq(cronNotices.userId, userId))
        .orderBy(desc(cronNotices.createdAt))
        .limit(limit)
        .all()
        .map(mapCronNotice)
    },
    settleCronNotice(id: string, summary: string, deliverySessionId?: string) {
      const notice = this.cronNoticeById(id)
      if (!notice || notice.summary) return false
      const duplicate = orm
        .select()
        .from(cronNotices)
        .where(
          and(
            eq(cronNotices.userId, notice.userId),
            eq(cronNotices.jobId, notice.jobId),
            eq(cronNotices.summary, summary),
            isNull(cronNotices.viewedAt),
          ),
        )
        .get()
      if (duplicate) {
        orm.delete(cronNotices).where(eq(cronNotices.id, id)).run()
        return true
      }
      orm
        .update(cronNotices)
        .set({ summary, deliverySessionId })
        .where(eq(cronNotices.id, id))
        .run()
      return true
    },
    viewCronNotice(id: string, userId: string) {
      orm
        .update(cronNotices)
        .set({ viewedAt: Date.now() })
        .where(
          and(
            eq(cronNotices.id, id),
            eq(cronNotices.userId, userId),
            isNotNull(cronNotices.summary),
            isNull(cronNotices.viewedAt),
          ),
        )
        .run()
    },
    createInstalledPlugin(
      row: Omit<
        InstalledPlugin,
        | "manifest"
        | "applied"
        | "source"
        | "localPath"
        | "latestVersion"
        | "latestCheckedAt"
        | "webhookToken"
      > & {
        manifest: string
        applied?: string
        source?: InstalledPluginSource
        localPath?: string | null
        latestVersion?: string | null
        latestCheckedAt?: number | null
        webhookToken?: string | null
      },
    ) {
      // Upsert on (user, plugin): a killed install, a concurrent install, or
      // a remove that raced a retry must never surface as a UNIQUE failure —
      // the fresh apply simply replaces the stale row.
      orm
        .insert(installedPlugins)
        .values({
          ...row,
          source: row.source ?? "marketplace",
          localPath: row.localPath ?? null,
          latestVersion: row.latestVersion ?? null,
          latestCheckedAt: row.latestCheckedAt ?? null,
          webhookToken: row.webhookToken ?? null,
        })
        .onConflictDoUpdate({
          target: [installedPlugins.userId, installedPlugins.pluginId],
          set: {
            version: row.version,
            manifest: row.manifest,
            readme: row.readme ?? null,
            source: row.source ?? "marketplace",
            localPath: row.localPath ?? null,
            updatedAt: row.updatedAt,
          },
        })
        .run()
    },
    // Hot check for Desktop HTTP and socket traffic. Never parse the plugin
    // payload or load credentials when validating a frame lease.
    desktopFrameAuthorized(
      userId: string,
      sessionHash: string,
      pluginId: string,
      revision: string,
      now: number,
    ) {
      return Boolean(
        sqlite
          .query(`
        SELECT 1 FROM sessions s
        JOIN users u ON u.id = s.user_id
        JOIN installed_plugins p ON p.user_id = u.id
        WHERE s.token_hash = ? AND s.expires_at > ? AND u.id = ?
          AND u.disabled = 0 AND u.must_change_password = 0
          AND p.plugin_id = ? AND p.enabled = 1 AND p.frame_revision = ?
      `)
          .get(sessionHash, now, userId, pluginId, revision),
      )
    },
    // After a public route and its secret have been approved, keep that
    // decision bound to the same install. The revision rotates on every
    // manifest replacement and enablement change. Avoid materializing the
    // manifest or desktop credentials on each WebSocket frame.
    publicWebhookActive(
      userId: string,
      pluginId: string,
      installId: string,
      revision: string | undefined,
      approvedToken: string | null,
    ) {
      if (!revision) return false
      return Boolean(
        sqlite
          .query(`
        SELECT 1 FROM installed_plugins p
        JOIN users u ON u.id = p.user_id
        JOIN desktops d ON d.user_id = u.id
        WHERE p.user_id = ? AND p.plugin_id = ? AND p.id = ?
          AND p.enabled = 1 AND p.frame_revision = ? AND p.webhook_token IS ?
          AND u.disabled = 0
      `)
          .get(userId, pluginId, installId, revision, approvedToken),
      )
    },
    saveChatRendererFiles(installId: string, files: Map<string, string>) {
      for (const [source, content] of files)
        orm.insert(chatRendererFiles).values({ installId, source, content }).run()
    },
    chatRendererFile(installId: string, source: string) {
      return orm.select({ content: chatRendererFiles.content }).from(chatRendererFiles)
        .where(and(eq(chatRendererFiles.installId, installId), eq(chatRendererFiles.source, source)))
        .get()?.content
    },
    enabledPluginUsers() {
      return orm.selectDistinct({ userId: installedPlugins.userId })
        .from(installedPlugins)
        .where(eq(installedPlugins.enabled, true))
        .all()
    },
    // Avoid copying entire manifests, READMEs and setup logs for unrelated
    // plugins on every thread event. Legacy malformed manifests match nothing.
    pluginHookCandidates(userId: string, event: string, target?: string) {
      return orm
        .select()
        .from(installedPlugins)
        .where(
          and(
            eq(installedPlugins.userId, userId),
            eq(installedPlugins.enabled, true),
            target ? eq(installedPlugins.pluginId, target) : undefined,
            sql`EXISTS (
              SELECT 1 FROM json_each(
                CASE WHEN json_valid(${installedPlugins.manifest})
                  THEN ${installedPlugins.manifest} END, '$.hooks'
              ) h
              WHERE CASE WHEN h.type = 'object'
                THEN json_extract(h.value, '$.event') END = ${event}
            )`,
          ),
        )
        .orderBy(installedPlugins.createdAt)
        .all()
        .map(mapInstalledPlugin)
        .filter((row): row is InstalledPlugin => row !== null)
    },
    // A replacement or disable/enable cycle rotates frame_revision even
    // when the plugin ID, version and hooks JSON all stay the same.
    pluginHookActive(
      row: Pick<InstalledPlugin, "id" | "userId" | "pluginId" | "frameRevision">,
      desktop: Pick<Desktop, "llmToken" | "opencodePassword">,
    ) {
      if (!row.frameRevision) return false
      return Boolean(
        sqlite
          .query(`
            SELECT 1 FROM installed_plugins p
            JOIN users u ON u.id = p.user_id
            JOIN desktops d ON d.user_id = u.id
            WHERE p.id = ? AND p.user_id = ? AND p.plugin_id = ?
              AND p.enabled = 1 AND p.frame_revision = ?
              AND u.disabled = 0 AND u.must_change_password = 0
              AND d.llm_token = ? AND d.opencode_password = ?
          `)
          .get(
            row.id,
            row.userId,
            row.pluginId,
            row.frameRevision,
            desktop.llmToken,
            desktop.opencodePassword,
          ),
      )
    },
    installedPlugins(userId: string) {
      return orm
        .select()
        .from(installedPlugins)
        .where(eq(installedPlugins.userId, userId))
        .orderBy(installedPlugins.createdAt)
        .all()
        .map(mapInstalledPlugin)
        .filter((row): row is InstalledPlugin => row !== null)
    },
    installedPlugin(userId: string, pluginId: string) {
      return mapInstalledPlugin(
        orm
          .select()
          .from(installedPlugins)
          .where(
            and(
              eq(installedPlugins.userId, userId),
              eq(installedPlugins.pluginId, pluginId),
            ),
          )
          .get(),
      )
    },
    installedPluginsByPluginId(pluginId: string) {
      return orm
        .select()
        .from(installedPlugins)
        .where(eq(installedPlugins.pluginId, pluginId))
        .orderBy(installedPlugins.createdAt)
        .all()
        .map(mapInstalledPlugin)
        .filter((row): row is InstalledPlugin => row !== null)
    },
    setInstalledPluginWebhookToken(
      userId: string,
      pluginId: string,
      token: string | null,
    ) {
      if (!this.installedPlugin(userId, pluginId)) return null
      orm
        .update(installedPlugins)
        .set({ webhookToken: token, updatedAt: Date.now() })
        .where(
          and(
            eq(installedPlugins.userId, userId),
            eq(installedPlugins.pluginId, pluginId),
          ),
        )
        .run()
      return this.installedPlugin(userId, pluginId)
    },
    setInstalledPluginEnabled(
      userId: string,
      pluginId: string,
      enabled: boolean,
    ) {
      if (!this.installedPlugin(userId, pluginId)) return null
      orm
        .update(installedPlugins)
        .set({ enabled, updatedAt: Date.now() })
        .where(
          and(
            eq(installedPlugins.userId, userId),
            eq(installedPlugins.pluginId, pluginId),
          ),
        )
        .run()
      return this.installedPlugin(userId, pluginId)
    },
    updateInstalledPlugin(
      userId: string,
      pluginId: string,
      changes: {
        version: string
        manifest: string
        readme: string | null
        source?: InstalledPluginSource
        localPath?: string | null
      },
    ) {
      if (!this.installedPlugin(userId, pluginId)) return null
      orm
        .update(installedPlugins)
        .set({
          version: changes.version,
          manifest: changes.manifest,
          readme: changes.readme,
          // The version moved: the stored "latest" is stale until re-checked.
          latestVersion: null,
          latestCheckedAt: null,
          ...(changes.source !== undefined ? { source: changes.source } : {}),
          ...(changes.localPath !== undefined
            ? { localPath: changes.localPath }
            : {}),
          updatedAt: Date.now(),
        })
        .where(
          and(
            eq(installedPlugins.userId, userId),
            eq(installedPlugins.pluginId, pluginId),
          ),
        )
        .run()
      return this.installedPlugin(userId, pluginId)
    },
    setInstalledPluginLatest(
      userId: string,
      pluginId: string,
      latestVersion: string | null,
    ) {
      if (!this.installedPlugin(userId, pluginId)) return
      orm
        .update(installedPlugins)
        .set({
          latestVersion,
          latestCheckedAt: Date.now(),
          updatedAt: Date.now(),
        })
        .where(
          and(
            eq(installedPlugins.userId, userId),
            eq(installedPlugins.pluginId, pluginId),
          ),
        )
        .run()
    },
    setInstalledPluginApplied(
      userId: string,
      pluginId: string,
      applied: PluginAppliedLog,
    ) {
      orm
        .update(installedPlugins)
        .set({ applied: JSON.stringify(applied), updatedAt: Date.now() })
        .where(
          and(
            eq(installedPlugins.userId, userId),
            eq(installedPlugins.pluginId, pluginId),
          ),
        )
        .run()
    },
    /**
     * Atomically merges `applied.compatTest` onto the current row inside a
     * synchronous SQLite transaction, aborting if the install was disabled,
     * deleted, upgraded, or had its review revision changed while the sandbox
     * test was running.
     */
    setInstalledPluginCompatTest(
      userId: string,
      pluginId: string,
      expected: {
        rowId: string
        version: string
        reviewRevision?: string | null
      },
      receipt: PluginCompatTestReceipt,
    ): boolean {
      return orm.transaction((tx) => {
        const current = tx
          .select()
          .from(installedPlugins)
          .where(
            and(
              eq(installedPlugins.userId, userId),
              eq(installedPlugins.pluginId, pluginId),
            ),
          )
          .get()
        if (!current || !current.enabled) return false
        if (current.id !== expected.rowId || current.version !== expected.version) {
          return false
        }
        const mapped = mapInstalledPlugin(current)
        if (!mapped) return false
        const currentRev = mapped.applied.review?.revision ?? null
        const expectedRev = expected.reviewRevision ?? null
        if (currentRev !== expectedRev) return false
        const nextApplied: PluginAppliedLog = {
          ...mapped.applied,
          compatTest: receipt,
        }
        tx.update(installedPlugins)
          .set({ applied: JSON.stringify(nextApplied), updatedAt: Date.now() })
          .where(
            and(
              eq(installedPlugins.userId, userId),
              eq(installedPlugins.pluginId, pluginId),
            ),
          )
          .run()
        return true
      })
    },
    deleteInstalledPlugin(userId: string, pluginId: string) {
      if (!this.installedPlugin(userId, pluginId)) return false
      orm
        .delete(installedPlugins)
        .where(
          and(
            eq(installedPlugins.userId, userId),
            eq(installedPlugins.pluginId, pluginId),
          ),
        )
        .run()
      orm
        .delete(pluginSettings)
        .where(
          and(
            eq(pluginSettings.userId, userId),
            eq(pluginSettings.pluginId, pluginId),
          ),
        )
        .run()
      return true
    },
    pluginSettings(userId: string, pluginId: string): PluginSetting[] {
      return orm
        .select()
        .from(pluginSettings)
        .where(
          and(
            eq(pluginSettings.userId, userId),
            eq(pluginSettings.pluginId, pluginId),
          ),
        )
        .all()
        .map((row) => ({
          key: row.key,
          value: row.value,
          updatedAt: row.updatedAt,
        }))
    },
    setPluginSetting(
      userId: string,
      pluginId: string,
      key: string,
      value: string,
    ) {
      const updatedAt = Date.now()
      orm
        .insert(pluginSettings)
        .values({ userId, pluginId, key, value, updatedAt })
        .onConflictDoUpdate({
          target: [
            pluginSettings.userId,
            pluginSettings.pluginId,
            pluginSettings.key,
          ],
          set: { value, updatedAt },
        })
        .run()
    },
    deletePluginSetting(userId: string, pluginId: string, key: string) {
      orm
        .delete(pluginSettings)
        .where(
          and(
            eq(pluginSettings.userId, userId),
            eq(pluginSettings.pluginId, pluginId),
            eq(pluginSettings.key, key),
          ),
        )
        .run()
    },
    dashboardLayout(userId: string): string | null {
      const row = orm
        .select()
        .from(dashboardLayouts)
        .where(eq(dashboardLayouts.userId, userId))
        .get()
      return row?.layout ?? null
    },
    setDashboardLayout(userId: string, layout: string) {
      const updatedAt = Date.now()
      orm
        .insert(dashboardLayouts)
        .values({ userId, layout, updatedAt })
        .onConflictDoUpdate({
          target: dashboardLayouts.userId,
          set: { layout, updatedAt },
        })
        .run()
    },
    atomic<T>(fn: () => T): T {
      return sqlite.transaction(fn).immediate()
    },
    getSetting(key: string): string | null {
      const row = orm
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, key))
        .get()
      return row?.value ?? null
    },
    setSetting(key: string, value: string) {
      const updatedAt = Date.now()
      orm
        .insert(appSettings)
        .values({ key, value, updatedAt })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value, updatedAt },
        })
        .run()
    },
    createWorkspaceMedia(row: WorkspaceMedia): boolean {
      const existing = orm
        .select({ id: workspaceMedia.id })
        .from(workspaceMedia)
        .where(
          and(
            eq(workspaceMedia.messageId, row.messageId),
            eq(workspaceMedia.path, row.path),
          ),
        )
        .get()
      if (existing) return false
      orm.insert(workspaceMedia).values(row).run()
      return true
    },
    workspaceMedia(id: string, userId: string): WorkspaceMedia | null {
      const row = orm
        .select()
        .from(workspaceMedia)
        .where(
          and(eq(workspaceMedia.id, id), eq(workspaceMedia.userId, userId)),
        )
        .get()
      return row ?? null
    },
    workspaceMediaForSession(
      userId: string,
      sessionId: string,
    ): WorkspaceMedia[] {
      return orm
        .select()
        .from(workspaceMedia)
        .where(
          and(
            eq(workspaceMedia.userId, userId),
            eq(workspaceMedia.sessionId, sessionId),
          ),
        )
        .all()
    },
    workspaceMediaForUser(userId: string): WorkspaceMedia[] {
      return orm
        .select()
        .from(workspaceMedia)
        .where(eq(workspaceMedia.userId, userId))
        .all()
    },
    workspaceMediaUsedBytes(): number {
      const row = orm
        .select({ total: sum(workspaceMedia.bytes) })
        .from(workspaceMedia)
        .get()
      return Number(row?.total ?? 0)
    },
    workspaceMediaOldest(limit: number): WorkspaceMedia[] {
      return orm
        .select()
        .from(workspaceMedia)
        .orderBy(asc(workspaceMedia.createdAt), asc(workspaceMedia.id))
        .limit(limit)
        .all()
    },
    deleteWorkspaceMedia(ids: string[]): WorkspaceMedia[] {
      if (ids.length === 0) return []
      const rows = orm
        .select()
        .from(workspaceMedia)
        .where(inArray(workspaceMedia.id, ids))
        .all()
      orm.delete(workspaceMedia).where(inArray(workspaceMedia.id, ids)).run()
      return rows
    },
    mediaAlbums(userId: string): MediaAlbum[] {
      return orm
        .select()
        .from(mediaAlbums)
        .where(eq(mediaAlbums.userId, userId))
        .orderBy(desc(mediaAlbums.createdAt), desc(mediaAlbums.id))
        .all()
    },
    mediaAlbum(id: string, userId: string): MediaAlbum | null {
      return (
        orm
          .select()
          .from(mediaAlbums)
          .where(and(eq(mediaAlbums.id, id), eq(mediaAlbums.userId, userId)))
          .get() ?? null
      )
    },
    mediaAlbumByName(userId: string, name: string): MediaAlbum | null {
      return (
        orm
          .select()
          .from(mediaAlbums)
          .where(
            and(eq(mediaAlbums.userId, userId), eq(mediaAlbums.name, name)),
          )
          .get() ?? null
      )
    },
    mediaAlbumBySession(userId: string, sessionId: string): MediaAlbum | null {
      return (
        orm
          .select()
          .from(mediaAlbums)
          .where(
            and(
              eq(mediaAlbums.userId, userId),
              eq(mediaAlbums.sessionId, sessionId),
            ),
          )
          .get() ?? null
      )
    },
    createMediaAlbum(row: MediaAlbum) {
      orm.insert(mediaAlbums).values(row).run()
    },
    deleteMediaAlbum(id: string, userId: string): boolean {
      const row = this.mediaAlbum(id, userId)
      if (!row) return false
      orm.delete(mediaAlbums).where(eq(mediaAlbums.id, id)).run()
      return true
    },
    mediaItemsForAlbum(userId: string, albumId: string): MediaItem[] {
      return orm
        .select()
        .from(mediaItems)
        .where(
          and(eq(mediaItems.userId, userId), eq(mediaItems.albumId, albumId)),
        )
        .orderBy(desc(mediaItems.createdAt), desc(mediaItems.id))
        .all()
        .map(asMediaItem)
    },
    mediaItem(id: string, userId: string): MediaItem | null {
      const row = orm
        .select()
        .from(mediaItems)
        .where(and(eq(mediaItems.id, id), eq(mediaItems.userId, userId)))
        .get()
      return row ? asMediaItem(row) : null
    },
    mediaItemBySha(albumId: string, sha256: string): MediaItem | null {
      const row = orm
        .select()
        .from(mediaItems)
        .where(
          and(eq(mediaItems.albumId, albumId), eq(mediaItems.sha256, sha256)),
        )
        .get()
      return row ? asMediaItem(row) : null
    },
    mediaItemByMessagePath(
      messageId: string,
      sourcePath: string,
    ): MediaItem | null {
      const row = orm
        .select()
        .from(mediaItems)
        .where(
          and(
            eq(mediaItems.messageId, messageId),
            eq(mediaItems.sourcePath, sourcePath),
          ),
        )
        .get()
      return row ? asMediaItem(row) : null
    },
    createMediaItem(row: MediaItem): boolean {
      if (this.mediaItemBySha(row.albumId, row.sha256)) return false
      if (
        row.messageId &&
        this.mediaItemByMessagePath(row.messageId, row.sourcePath)
      )
        return false
      try {
        orm.insert(mediaItems).values(row).run()
        return true
      } catch {
        return false
      }
    },
    deleteMediaItem(id: string, userId: string): MediaItem | null {
      const row = this.mediaItem(id, userId)
      if (!row) return null
      orm.delete(mediaItems).where(eq(mediaItems.id, id)).run()
      return row
    },
    deleteMediaItems(ids: string[]): MediaItem[] {
      if (ids.length === 0) return []
      const rows = orm
        .select()
        .from(mediaItems)
        .where(inArray(mediaItems.id, ids))
        .all()
      orm.delete(mediaItems).where(inArray(mediaItems.id, ids)).run()
      return rows.map(asMediaItem)
    },
    mediaItemsForUser(userId: string): MediaItem[] {
      return orm
        .select()
        .from(mediaItems)
        .where(eq(mediaItems.userId, userId))
        .all()
        .map(asMediaItem)
    },
    mediaVaultUsedBytes(): number {
      const row = orm
        .select({ total: sum(mediaItems.bytes) })
        .from(mediaItems)
        .get()
      return Number(row?.total ?? 0)
    },
    mediaVaultOldest(limit: number): MediaItem[] {
      return orm
        .select()
        .from(mediaItems)
        .orderBy(asc(mediaItems.createdAt), asc(mediaItems.id))
        .limit(limit)
        .all()
        .map(asMediaItem)
    },
    listUsers() {
      return orm
        .select({
          id: users.id,
          email: users.email,
          role: users.role,
          createdAt: users.createdAt,
          mustChangePassword: users.mustChangePassword,
          disabled: users.disabled,
          lastActiveAt: desktops.lastActiveAt,
        })
        .from(users)
        .leftJoin(desktops, eq(desktops.userId, users.id))
        .orderBy(users.email)
        .all()
        .map(
          (row) =>
            ({
              id: row.id,
              email: row.email,
              role: row.role === "admin" ? "admin" : "user",
              createdAt: row.createdAt,
              mustChangePassword: row.mustChangePassword,
              disabled: row.disabled,
              lastActiveAt: row.lastActiveAt,
            }) satisfies PublicUserRow,
        )
    },
    enabledUserIds() {
      return orm
        .select({ id: users.id })
        .from(users)
        .where(eq(users.disabled, false))
        .all()
        .map((row) => row.id)
    },
    enabledAdminCount() {
      const row = orm
        .select({ n: count() })
        .from(users)
        .where(and(eq(users.role, "admin"), eq(users.disabled, false)))
        .get()
      return Number(row?.n ?? 0)
    },
    setDisabled(userId: string, disabled: boolean) {
      orm.update(users).set({ disabled }).where(eq(users.id, userId)).run()
    },
    setRole(userId: string, role: Role) {
      orm.update(users).set({ role }).where(eq(users.id, userId)).run()
    },
    forcePasswordReset(userId: string) {
      orm
        .update(users)
        .set({ mustChangePassword: true })
        .where(eq(users.id, userId))
        .run()
    },
    deleteUserSessions(userId: string) {
      orm.delete(sessions).where(eq(sessions.userId, userId)).run()
    },
    rotateDesktopTokens(
      userId: string,
      tokens: {
        llmToken: string
        opencodePassword: string
        vikingKey: string
      },
    ) {
      orm.update(desktops).set(tokens).where(eq(desktops.userId, userId)).run()
    },
    resetDesktopState(userId: string) {
      orm.transaction((tx) => {
        workers.pause(userId)
        tx.delete(appSettings).where(eq(appSettings.key, `web_search:${userId}`)).run()
        tx.delete(appSettings).where(eq(appSettings.key, `experiences:${userId}`)).run()
        tx.delete(appSettings)
          .where(inArray(appSettings.key, desktopSettingKeys(userId)))
          .run()
        // Intentionally preserve provider_oauth_accounts, provider_accounts_managed:*,
        // and provider_pending_wipe:* so saved multi-account profiles re-materialize
        // cleanly on the next desktop boot and match ProtectedVault blobs.
        tx.delete(councils).where(eq(councils.userId, userId)).run()
        tx.delete(councilMembers).where(eq(councilMembers.userId, userId)).run()
        tx.delete(delegationWatches).where(eq(delegationWatches.userId, userId)).run()
        tx.delete(agentQuestions).where(eq(agentQuestions.userId, userId)).run()
        tx.delete(appSettings)
          .where(eq(appSettings.key, `plugin_reviews:${userId}`))
          .run()
        tx.delete(appSettings)
          .where(eq(appSettings.key, `screen_notices:${userId}`))
          .run()
        tx.delete(cronJobs).where(eq(cronJobs.userId, userId)).run()
        tx.delete(cronNotices).where(eq(cronNotices.userId, userId)).run()
        tx.delete(threadPersonas).where(eq(threadPersonas.userId, userId)).run()
        tx.delete(threadModels).where(eq(threadModels.userId, userId)).run()
        tx.delete(threadVikingProjects)
          .where(eq(threadVikingProjects.userId, userId))
          .run()
        tx.delete(sandboxThreads).where(eq(sandboxThreads.userId, userId)).run()
        tx.delete(pendingSkills).where(eq(pendingSkills.userId, userId)).run()
        tx.delete(threadRelayGrants)
          .where(eq(threadRelayGrants.userId, userId))
          .run()
        tx.delete(threadForks).where(eq(threadForks.userId, userId)).run()
        tx.delete(threadDeletions).where(eq(threadDeletions.userId, userId)).run()
        tx.delete(threadQueue).where(eq(threadQueue.userId, userId)).run()
        tx.delete(threadScreenOutcomes)
          .where(eq(threadScreenOutcomes.userId, userId))
          .run()
        tx.delete(chromeBindings).where(eq(chromeBindings.userId, userId)).run()
        tx.delete(chromeOperations)
          .where(eq(chromeOperations.userId, userId))
          .run()
        tx.delete(chromeProfiles).where(eq(chromeProfiles.userId, userId)).run()
        tx.delete(threadScreens).where(eq(threadScreens.userId, userId)).run()
        tx.delete(threadTitles).where(eq(threadTitles.userId, userId)).run()
        tx.delete(threadDirAssignments)
          .where(eq(threadDirAssignments.userId, userId))
          .run()
        tx.delete(threadDirs).where(eq(threadDirs.userId, userId)).run()
        const resetAt = Date.now()
        tx.update(threadDrafts)
          .set({
            text: "",
            personaId: "assistant",
            dirId: null,
            projectId: null,
            unlimitedSteps: false,
            sandboxProfile: null,
            modelKey: null,
            effort: null,
            version: sql`${threadDrafts.version} + 1`,
            updatedAt: sql`MAX(${resetAt}, ${threadDrafts.updatedAt} + 1)`,
            deletedAt: sql`MAX(${resetAt}, ${threadDrafts.updatedAt} + 1)`,
          })
          .where(
            and(
              eq(threadDrafts.userId, userId),
              isNull(threadDrafts.deletedAt),
            ),
          )
          .run()
        tx.delete(projects).where(eq(projects.userId, userId)).run()
        tx.delete(mediaItems).where(eq(mediaItems.userId, userId)).run()
        tx.delete(mediaAlbums).where(eq(mediaAlbums.userId, userId)).run()
        tx.delete(workspaceMedia).where(eq(workspaceMedia.userId, userId)).run()
      })
    },
    deleteUser(userId: string) {
      orm.transaction((tx) => {
        // Account passwords survive desktop resets, but never account deletion.
        tx.delete(appSettings).where(eq(appSettings.key, `password_vault_v1:${userId}`)).run()
        tx.delete(appSettings).where(eq(appSettings.key, `web_search:${userId}`)).run()
        tx.delete(appSettings).where(eq(appSettings.key, `experiences:${userId}`)).run()
        tx.delete(appSettings)
          .where(inArray(appSettings.key, desktopSettingKeys(userId)))
          .run()
        const managedPrefix = `provider_accounts_managed:${userId}:`
        const wipePrefix = `provider_pending_wipe:${userId}:`
        tx.delete(appSettings)
          .where(
            or(
              sql`substr(${appSettings.key}, 1, ${managedPrefix.length}) = ${managedPrefix}`,
              sql`substr(${appSettings.key}, 1, ${wipePrefix.length}) = ${wipePrefix}`,
            ),
          )
          .run()
        tx.delete(providerOauthAccounts)
          .where(
            and(
              eq(providerOauthAccounts.userId, userId),
              eq(providerOauthAccounts.scope, "personal"),
            ),
          )
          .run()
        tx.delete(councils).where(eq(councils.userId, userId)).run()
        tx.delete(councilMembers).where(eq(councilMembers.userId, userId)).run()
        tx.delete(delegationWatches).where(eq(delegationWatches.userId, userId)).run()
        tx.delete(agentQuestions).where(eq(agentQuestions.userId, userId)).run()
        tx.delete(appSettings)
          .where(eq(appSettings.key, `plugin_reviews:${userId}`))
          .run()
        tx.delete(appSettings)
          .where(eq(appSettings.key, `screen_notices:${userId}`))
          .run()
        tx.delete(sessions).where(eq(sessions.userId, userId)).run()
        tx.delete(userTotp).where(eq(userTotp.userId, userId)).run()
        tx.delete(userRecoveryCodes)
          .where(eq(userRecoveryCodes.userId, userId))
          .run()
        tx.delete(userPasskeys).where(eq(userPasskeys.userId, userId)).run()
        tx.delete(desktops).where(eq(desktops.userId, userId)).run()
        tx.delete(usageEvents).where(eq(usageEvents.userId, userId)).run()
        tx.delete(cronJobs).where(eq(cronJobs.userId, userId)).run()
        tx.delete(cronNotices).where(eq(cronNotices.userId, userId)).run()
        tx.delete(personas).where(eq(personas.userId, userId)).run()
        tx.delete(builtinPersonaScopes)
          .where(eq(builtinPersonaScopes.userId, userId))
          .run()
        tx.delete(threadPersonas).where(eq(threadPersonas.userId, userId)).run()
        tx.delete(threadModels).where(eq(threadModels.userId, userId)).run()
        tx.delete(threadVikingProjects)
          .where(eq(threadVikingProjects.userId, userId))
          .run()
        tx.delete(vikingProjectMembers)
          .where(eq(vikingProjectMembers.userId, userId))
          .run()
        tx.delete(sandboxThreads).where(eq(sandboxThreads.userId, userId)).run()
        tx.delete(sandboxProfiles)
          .where(eq(sandboxProfiles.userId, userId))
          .run()
        tx.delete(pendingSkills).where(eq(pendingSkills.userId, userId)).run()
        tx.delete(threadRelayGrants)
          .where(eq(threadRelayGrants.userId, userId))
          .run()
        tx.delete(threadForks).where(eq(threadForks.userId, userId)).run()
        tx.delete(threadDeletions).where(eq(threadDeletions.userId, userId)).run()
        tx.delete(threadQueue).where(eq(threadQueue.userId, userId)).run()
        tx.delete(threadScreenOutcomes)
          .where(eq(threadScreenOutcomes.userId, userId))
          .run()
        tx.delete(chromeBindings).where(eq(chromeBindings.userId, userId)).run()
        tx.delete(chromeOperations)
          .where(eq(chromeOperations.userId, userId))
          .run()
        tx.delete(chromeProfiles).where(eq(chromeProfiles.userId, userId)).run()
        tx.delete(threadScreens).where(eq(threadScreens.userId, userId)).run()
        tx.delete(threadTitles).where(eq(threadTitles.userId, userId)).run()
        tx.delete(threadDirAssignments)
          .where(eq(threadDirAssignments.userId, userId))
          .run()
        tx.delete(threadDirs).where(eq(threadDirs.userId, userId)).run()
        tx.delete(threadDrafts).where(eq(threadDrafts.userId, userId)).run()
        tx.delete(improvements).where(eq(improvements.userId, userId)).run()
        tx.delete(userKeys).where(eq(userKeys.userId, userId)).run()
        tx.delete(installedPlugins)
          .where(eq(installedPlugins.userId, userId))
          .run()
        tx.delete(pluginSettings).where(eq(pluginSettings.userId, userId)).run()
        tx.delete(dashboardLayouts)
          .where(eq(dashboardLayouts.userId, userId))
          .run()
        tx.delete(mediaItems).where(eq(mediaItems.userId, userId)).run()
        tx.delete(mediaAlbums).where(eq(mediaAlbums.userId, userId)).run()
        tx.delete(workspaceMedia).where(eq(workspaceMedia.userId, userId)).run()
        tx.delete(watchdogFindings)
          .where(eq(watchdogFindings.userId, userId))
          .run()
        tx.delete(users).where(eq(users.id, userId)).run()
      })
    },
    recordUsage(event: UsageEvent) {
      orm.insert(usageEvents).values(event).run()
    },
    usageGrouped(since: number, userId?: string) {
      const day = sql<number>`(${usageEvents.createdAt} / 86400000) * 86400000`
      const rows = orm
        .select({
          userId: usageEvents.userId,
          // Resolve the label once per group, after the time and account filters.
          email: sql<string | null>`(select email from users where id = ${usageEvents.userId})`,
          kind: usageEvents.kind,
          day,
          promptTokens: sum(usageEvents.promptTokens),
          completionTokens: sum(usageEvents.completionTokens),
          totalTokens: sum(usageEvents.totalTokens),
          calls: count(),
        })
        .from(usageEvents)
        .where(
          userId
            ? and(
                gte(usageEvents.createdAt, since),
                eq(usageEvents.userId, userId),
              )
            : gte(usageEvents.createdAt, since),
        )
        .groupBy(usageEvents.userId, usageEvents.kind, day)
        .all()
      return rows.map((row) => ({
        userId: String(row.userId),
        email: row.email,
        kind: String(row.kind),
        day: Number(row.day),
        promptTokens: Number(row.promptTokens),
        completionTokens: Number(row.completionTokens),
        totalTokens: Number(row.totalTokens),
        calls: Number(row.calls),
      })) satisfies UsageGroup[]
    },
    usageSumSince(userId: string, sinceTs: number): number {
      const row = orm
        .select({ total: sum(usageEvents.totalTokens) })
        .from(usageEvents)
        .where(
          and(
            eq(usageEvents.userId, userId),
            gte(usageEvents.createdAt, sinceTs),
          ),
        )
        .get()
      return Number(row?.total ?? 0)
    },
    listInvites() {
      return orm
        .select({
          code: invites.code,
          email: invites.email,
          createdAt: invites.createdAt,
          usedAt: invites.usedAt,
        })
        .from(invites)
        .orderBy(desc(invites.createdAt))
        .all()
    },
    revokeInvite(code: string) {
      const row = orm
        .select({ code: invites.code })
        .from(invites)
        .where(and(eq(invites.code, code), isNull(invites.usedAt)))
        .get()
      if (!row) return false
      orm.delete(invites).where(eq(invites.code, code)).run()
      return true
    },
    improvementsSince(userId: string, since: number) {
      const row = orm
        .select({ n: count() })
        .from(improvements)
        .where(
          and(
            eq(improvements.userId, userId),
            gte(improvements.createdAt, since),
          ),
        )
        .get()
      return Number(row?.n ?? 0)
    },
    openImprovementByFingerprint(fingerprint: string) {
      return (
        orm
          .select()
          .from(improvements)
          .where(
            and(
              eq(improvements.fingerprint, fingerprint),
              eq(improvements.status, "open"),
            ),
          )
          .get() ?? null
      )
    },
    insertImprovement(row: Improvement) {
      orm.insert(improvements).values(row).run()
    },
    bumpImprovement(
      id: string,
      patch: {
        hits: number
        lastSeenAt: number
        detail: string
        sessionId: string | null
      },
    ) {
      orm.update(improvements).set(patch).where(eq(improvements.id, id)).run()
    },
    improvementById(id: string) {
      return (
        orm.select().from(improvements).where(eq(improvements.id, id)).get() ??
        null
      )
    },
    listImprovements(status?: ImprovementStatus) {
      return orm
        .select({
          id: improvements.id,
          userId: improvements.userId,
          sessionId: improvements.sessionId,
          kind: improvements.kind,
          surface: improvements.surface,
          title: improvements.title,
          detail: improvements.detail,
          fingerprint: improvements.fingerprint,
          hits: improvements.hits,
          status: improvements.status,
          note: improvements.note,
          createdAt: improvements.createdAt,
          lastSeenAt: improvements.lastSeenAt,
          resolvedAt: improvements.resolvedAt,
          plugin: improvements.plugin,
          routedTo: improvements.routedTo,
          issueUrl: improvements.issueUrl,
          externalId: improvements.externalId,
          email: users.email,
        })
        .from(improvements)
        .leftJoin(users, eq(improvements.userId, users.id))
        .where(status ? eq(improvements.status, status) : sql`1 = 1`)
        .orderBy(desc(improvements.lastSeenAt))
        .all()
    },
    setImprovementIssue(
      id: string,
      issue: {
        routedTo: ImprovementRoute
        issueUrl: string
        externalId: string | null
      },
    ) {
      orm.update(improvements).set(issue).where(eq(improvements.id, id)).run()
      return this.improvementById(id)
    },
    setImprovementStatus(
      id: string,
      status: ImprovementStatus,
      note?: string | null,
    ) {
      const row = this.improvementById(id)
      if (!row) return null
      const resolvedAt =
        status === "open" ? null : (row.resolvedAt ?? Date.now())
      orm
        .update(improvements)
        .set({
          status,
          resolvedAt,
          ...(note !== undefined ? { note } : {}),
        })
        .where(eq(improvements.id, id))
        .run()
      return this.improvementById(id)
    },
    listProviderOauthAccounts(
      userId: string,
      opts?: {
        scope?: "personal" | "team"
        provider?: "openai" | "codex" | "claude-code" | "antigravity"
      },
    ) {
      const conds = [eq(providerOauthAccounts.userId, userId)]
      if (opts?.scope) conds.push(eq(providerOauthAccounts.scope, opts.scope))
      if (opts?.provider)
        conds.push(eq(providerOauthAccounts.provider, opts.provider))
      return orm
        .select()
        .from(providerOauthAccounts)
        .where(and(...conds))
        .orderBy(
          desc(providerOauthAccounts.active),
          asc(providerOauthAccounts.createdAt),
        )
        .all()
    },
    listAllProviderOauthAccounts() {
      return orm
        .select()
        .from(providerOauthAccounts)
        .orderBy(
          desc(providerOauthAccounts.active),
          asc(providerOauthAccounts.createdAt),
        )
        .all()
    },
    getProviderOauthAccount(id: string) {
      return (
        orm
          .select()
          .from(providerOauthAccounts)
          .where(eq(providerOauthAccounts.id, id))
          .get() ?? null
      )
    },
    getActiveProviderOauthAccount(
      userId: string,
      scope: "personal" | "team",
      provider: "openai" | "codex" | "claude-code" | "antigravity",
    ) {
      return (
        orm
          .select()
          .from(providerOauthAccounts)
          .where(
            and(
              eq(providerOauthAccounts.userId, userId),
              eq(providerOauthAccounts.scope, scope),
              eq(providerOauthAccounts.provider, provider),
              eq(providerOauthAccounts.active, true),
            ),
          )
          .get() ?? null
      )
    },
    findProviderOauthAccountByIdentity(
      userId: string,
      scope: "personal" | "team",
      provider: "openai" | "codex" | "claude-code" | "antigravity",
      identityHash: string,
    ) {
      return (
        orm
          .select()
          .from(providerOauthAccounts)
          .where(
            and(
              eq(providerOauthAccounts.userId, userId),
              eq(providerOauthAccounts.scope, scope),
              eq(providerOauthAccounts.provider, provider),
              eq(providerOauthAccounts.identityHash, identityHash),
            ),
          )
          .get() ?? null
      )
    },
    upsertProviderOauthAccount(row: typeof providerOauthAccounts.$inferInsert) {
      orm.transaction((tx) => {
        if (row.active) {
          tx.update(providerOauthAccounts)
            .set({ active: false, updatedAt: row.updatedAt })
            .where(
              and(
                eq(providerOauthAccounts.userId, row.userId),
                eq(providerOauthAccounts.scope, row.scope),
                eq(providerOauthAccounts.provider, row.provider),
                eq(providerOauthAccounts.active, true),
              ),
            )
            .run()
        }
        tx.insert(providerOauthAccounts)
          .values(row)
          .onConflictDoUpdate({
            target: providerOauthAccounts.id,
            set: {
              label: row.label,
              accountHint: row.accountHint ?? null,
              identityHash: row.identityHash,
              planType: row.planType ?? null,
              active: row.active ?? false,
              revision: row.revision,
              status: row.status ?? "unknown",
              usageJson: row.usageJson ?? null,
              lastPollAt: row.lastPollAt ?? null,
              backoffUntil: row.backoffUntil ?? null,
              lastErrorCode: row.lastErrorCode ?? null,
              updatedAt: row.updatedAt,
              lastUsedAt: row.lastUsedAt ?? null,
            },
          })
          .run()
      })
      return this.getProviderOauthAccount(row.id)
    },
    renameProviderOauthAccount(
      userId: string,
      scope: "personal" | "team",
      id: string,
      label: string,
      updatedAt = Date.now(),
    ) {
      const res = orm
        .update(providerOauthAccounts)
        .set({ label, updatedAt })
        .where(
          and(
            eq(providerOauthAccounts.id, id),
            eq(providerOauthAccounts.userId, userId),
            eq(providerOauthAccounts.scope, scope),
          ),
        )
        .returning({ id: providerOauthAccounts.id })
        .all()
      return res.length > 0 ? this.getProviderOauthAccount(id) : null
    },
    setActiveProviderOauthAccount(
      userId: string,
      scope: "personal" | "team",
      provider: "openai" | "codex" | "claude-code" | "antigravity",
      accountId: string,
      now = Date.now(),
    ) {
      return orm.transaction((tx) => {
        const target = tx
          .select()
          .from(providerOauthAccounts)
          .where(
            and(
              eq(providerOauthAccounts.id, accountId),
              eq(providerOauthAccounts.userId, userId),
              eq(providerOauthAccounts.scope, scope),
              eq(providerOauthAccounts.provider, provider),
            ),
          )
          .get()
        if (!target) return null
        tx.update(providerOauthAccounts)
          .set({ active: false, updatedAt: now })
          .where(
            and(
              eq(providerOauthAccounts.userId, userId),
              eq(providerOauthAccounts.scope, scope),
              eq(providerOauthAccounts.provider, provider),
              eq(providerOauthAccounts.active, true),
            ),
          )
          .run()
        tx.update(providerOauthAccounts)
          .set({ active: true, lastUsedAt: now, updatedAt: now })
          .where(eq(providerOauthAccounts.id, accountId))
          .run()
        return (
          tx
            .select()
            .from(providerOauthAccounts)
            .where(eq(providerOauthAccounts.id, accountId))
            .get() ?? null
        )
      })
    },
    clearActiveProviderOauthAccount(
      userId: string,
      scope: "personal" | "team",
      provider: "openai" | "codex" | "claude-code" | "antigravity",
      now = Date.now(),
    ) {
      orm
        .update(providerOauthAccounts)
        .set({ active: false, updatedAt: now })
        .where(
          and(
            eq(providerOauthAccounts.userId, userId),
            eq(providerOauthAccounts.scope, scope),
            eq(providerOauthAccounts.provider, provider),
            eq(providerOauthAccounts.active, true),
          ),
        )
        .run()
    },
    updateProviderOauthAccountQuota(
      id: string,
      patch: {
        status?: string
        usageJson?: string | null
        planType?: string | null
        lastPollAt?: number | null
        backoffUntil?: number | null
        lastErrorCode?: string | null
        revision?: string
        accountHint?: string | null
        updatedAt?: number
      },
    ) {
      const updatedAt = patch.updatedAt ?? Date.now()
      const res = orm
        .update(providerOauthAccounts)
        .set({ ...patch, updatedAt })
        .where(eq(providerOauthAccounts.id, id))
        .returning({ id: providerOauthAccounts.id })
        .all()
      return res.length > 0 ? this.getProviderOauthAccount(id) : null
    },
    deleteProviderOauthAccount(
      userId: string,
      scope: "personal" | "team",
      id: string,
    ) {
      const res = orm
        .delete(providerOauthAccounts)
        .where(
          and(
            eq(providerOauthAccounts.id, id),
            eq(providerOauthAccounts.userId, userId),
            eq(providerOauthAccounts.scope, scope),
          ),
        )
        .returning({ id: providerOauthAccounts.id })
        .all()
      return res.length > 0
    },
    close() {
      // Finalize Drizzle statements before snapshot recovery switches journal mode.
      sqlite.close(true)
    },
  }
}

export type Db = ReturnType<typeof openDatabase>
