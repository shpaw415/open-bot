import { sql } from "drizzle-orm"
import {
  blob,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core"

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role", { enum: ["admin", "user"] }).notNull(),
  createdAt: integer("created_at").notNull(),
  mustChangePassword: integer("must_change_password", { mode: "boolean" })
    .notNull()
    .default(true),
  disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
  // This user's marketplace API key (obm_…) — used to install paid plugins
  // (the purchase/license belongs to their marketplace account) and to fetch
  // their own publish identity. Falls back to the instance-wide
  // app_settings.marketplace_api_key when unset.
  marketplaceApiKey: text("marketplace_api_key"),
})

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: integer("expires_at").notNull(),
})

// Two-factor auth (opt-in per user). A TOTP row exists from setup;
// confirmedAt is set only after the user proves a live code, and only a
// confirmed row (or any passkey row) gates login. lastUsedStep is the
// TOTP time-step counter of the last accepted code — a code at or below
// it is a replay and is refused. The secret is stored like the other
// per-user credentials in this database (desktops tokens): the sqlite
// file is the trust boundary.
export const userTotp = sqliteTable("user_totp", {
  userId: text("user_id").primaryKey(),
  secret: text("secret").notNull(),
  confirmedAt: integer("confirmed_at"),
  lastUsedStep: integer("last_used_step").notNull().default(-1),
  createdAt: integer("created_at").notNull(),
})

// One-time recovery codes, stored as SHA-256 of the normalized code and
// shown to the user exactly once (at generation). A used code keeps its
// row with usedAt set so the remaining count stays honest.
export const userRecoveryCodes = sqliteTable(
  "user_recovery_codes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    codeHash: text("code_hash").notNull(),
    usedAt: integer("used_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("user_recovery_codes_user").on(table.userId)],
)

// WebAuthn credentials (passkeys used as a second factor). id is the
// credential id (base64url, as the browser reports it); publicKey is the
// raw COSE public key (base64url); counter is the authenticator signature
// counter for clone detection.
export const userPasskeys = sqliteTable(
  "user_passkeys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    publicKey: text("public_key").notNull(),
    counter: integer("counter").notNull().default(0),
    transports: text("transports").notNull().default("[]"),
    backedUp: integer("backed_up", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (table) => [index("user_passkeys_user").on(table.userId)],
)

export const invites = sqliteTable("invites", {
  code: text("code").primaryKey(),
  email: text("email"),
  createdAt: integer("created_at").notNull(),
  usedAt: integer("used_at"),
})

export const desktops = sqliteTable("desktops", {
  userId: text("user_id").primaryKey(),
  llmToken: text("llm_token").notNull(),
  opencodePassword: text("opencode_password").notNull(),
  vikingKey: text("viking_key").notNull(),
  selectedProvider: text("selected_provider"),
  selectedModel: text("selected_model"),
  lastActiveAt: integer("last_active_at").notNull(),
  vikingBaseUrl: text("viking_base_url"),
  vikingApiKey: text("viking_api_key"),
  vikingEmbedProvider: text("viking_embed_provider"),
  vikingEmbedAccountId: text("viking_embed_account_id"),
  vikingEmbedModel: text("viking_embed_model"),
  vikingEmbedDimension: integer("viking_embed_dimension"),
  vikingVlmModel: text("viking_vlm_model"),
  vikingVlmSource: text("viking_vlm_source"),
  vikingVlmProvider: text("viking_vlm_provider"),
  imageProvider: text("image_provider"),
  imageAccountId: text("image_account_id"),
  imageApiKey: text("image_api_key"),
  imageModel: text("image_model"),
  videoProvider: text("video_provider"),
  videoAccountId: text("video_account_id"),
  videoApiKey: text("video_api_key"),
  videoModel: text("video_model"),
  model3dProvider: text("model3d_provider"),
  model3dAccountId: text("model3d_account_id"),
  model3dApiKey: text("model3d_api_key"),
  model3dModel: text("model3d_model"),
  system1Provider: text("system1_provider"),
  system1Endpoint: text("system1_endpoint"),
  system1ApiKey: text("system1_api_key"),
  system1GatewayToken: text("system1_gateway_token"),
  system1Model: text("system1_model"),
  system1AccountId: text("system1_account_id"),
  system1GatewayId: text("system1_gateway_id"),
  system1Slug: text("system1_slug"),
  sttProvider: text("stt_provider"),
  sttAccountId: text("stt_account_id"),
  sttApiKey: text("stt_api_key"),
  sttModel: text("stt_model"),
  ttsProvider: text("tts_provider"),
  ttsAccountId: text("tts_account_id"),
  ttsApiKey: text("tts_api_key"),
  ttsModel: text("tts_model"),
  ttsVoice: text("tts_voice"),
  voiceLanguage: text("voice_language"),
  sttLanguage: text("stt_language"),
  watchdogEnabled: integer("watchdog_enabled", { mode: "boolean" })
    .notNull()
    .default(true),
  watchdogStopOnHigh: integer("watchdog_stop_on_high", { mode: "boolean" })
    .notNull()
    .default(true),
  watchdogProvider: text("watchdog_provider"),
  watchdogAccountId: text("watchdog_account_id"),
  watchdogApiKey: text("watchdog_api_key"),
  watchdogModel: text("watchdog_model"),
  watchdogBaseUrl: text("watchdog_base_url"),
  thinkingEffort: text("thinking_effort"),
  // Per-user desktop resource limits (admin-set). NULL = defaults: the
  // hardcoded 4 GB opencode container memory, the 2-core opencode CPU
  // allotment, and the host-wide desktop_disk_max_gb Hardware-view cap.
  memoryMb: integer("memory_mb"),
  diskGb: integer("disk_gb"),
  cpuCores: real("cpu_cores"),
  // Per-user agent step cap (user-set). NULL = DEFAULT_AGENT_STEP_CAP (512).
  agentStepCap: integer("agent_step_cap"),
})

export const userKeys = sqliteTable(
  "user_keys",
  {
    userId: text("user_id").notNull(),
    slug: text("slug").notNull(),
    apiKey: text("api_key"),
    accountId: text("account_id"),
    gatewayId: text("gateway_id"),
    gatewayToken: text("gateway_token"),
    gatewaySlug: text("gateway_slug"),
    baseUrl: text("base_url"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.slug] })],
)

export const usageEvents = sqliteTable(
  "usage_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    createdAt: integer("created_at").notNull(),
    kind: text("kind", { enum: ["chat", "small", "embed", "vlm"] }).notNull(),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    totalTokens: integer("total_tokens").notNull().default(0),
  },
  (table) => [index("usage_user_time").on(table.userId, table.createdAt)],
)

export const vikingProvider = sqliteTable(
  "viking_provider",
  {
    id: integer("id").primaryKey(),
    baseURL: text("base_url").notNull(),
    apiKey: text("api_key").notNull(),
    embedProvider: text("embed_provider"),
    embedAccountId: text("embed_account_id"),
    embedModel: text("embed_model").notNull(),
    embedDimension: integer("embed_dimension").notNull(),
    vlmModel: text("vlm_model").notNull(),
    vlmSource: text("vlm_source"),
    vlmProvider: text("vlm_provider"),
  },
  (table) => [check("viking_provider_id", sql`${table.id} = 1`)],
)

export const personas = sqliteTable(
  "personas",
  {
    id: text("id").notNull(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    instruction: text("instruction").notNull(),
    // Optional skill allowlists (JSON string arrays). skills null = all
    // skills; skills_extra extends a plugin-owned base list. mcp/mcp_extra
    // are the same model for MCP server names (null = all servers). The
    // none flags block every skill / server outright — the only way to do
    // that on a locked base (plugin or built-in persona).
    skills: text("skills"),
    skillsExtra: text("skills_extra"),
    skillsNone: integer("skills_none", { mode: "boolean" })
      .notNull()
      .default(false),
    mcp: text("mcp"),
    mcpExtra: text("mcp_extra"),
    mcpNone: integer("mcp_none", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.id] })],
)

export const threadPersonas = sqliteTable(
  "thread_personas",
  {
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    personaId: text("persona_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.sessionId] })],
)

// Built-in personas have no row in `personas` (they are code constants with a
// locked base scope: desktop seed skills / non-plugin MCP servers). This table
// stores only the user-added extensions per built-in persona, plus the
// block-all flags (none = every skill / server disabled).
export const builtinPersonaScopes = sqliteTable(
  "builtin_persona_scopes",
  {
    userId: text("user_id").notNull(),
    personaId: text("persona_id").notNull(),
    skillsExtra: text("skills_extra"),
    skillsNone: integer("skills_none", { mode: "boolean" })
      .notNull()
      .default(false),
    mcpExtra: text("mcp_extra"),
    mcpNone: integer("mcp_none", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.userId, table.personaId] })],
)

export const threadScreens = sqliteTable(
  "thread_screens",
  {
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    display: integer("display").notNull(),
    rfbPort: integer("rfb_port").notNull(),
    lastActiveAt: integer("last_active_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.sessionId] })],
)

export const threadScreenOutcomes = sqliteTable(
  "thread_screen_outcomes",
  {
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    stamp: text("stamp").notNull(),
    kind: text("kind", { enum: ["done", "later"] }).notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.sessionId] })],
)

export const threadTitles = sqliteTable(
  "thread_titles",
  {
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    title: text("title").notNull(),
    author: text("author", { enum: ["ob", "user"] }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.sessionId] }),
    index("titles_recent").on(table.userId, table.createdAt),
  ],
)

// Per-thread model + reasoning-effort choice made at thread creation
// (`ob-thread start --model/--effort`, e.g. one pick per council member).
// Null columns mean "desktop default" for that half; the row exists only
// when at least one half was chosen. Follow-up prompts into the thread
// (`ob-thread post`) re-apply the same choice, and the council viewer
// reads it to label each member.
export const threadModels = sqliteTable(
  "thread_models",
  {
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    providerId: text("provider_id"),
    modelId: text("model_id"),
    effort: text("effort"),
    // The opencode agent the thread's prompts run on (#168): "build-unlimited"
    // (steps:"unlimited" at start or a later --steps unlimited) or "build" (an
    // explicit --steps default). Null = never chosen: prompts carry no agent
    // and run on the desktop default.
    agent: text("agent"),
  },
  (table) => [primaryKey({ columns: [table.userId, table.sessionId] })],
)

// Sandbox threads (docs/sandbox-threads-spec.md): a profile is a named
// per-user capability grant (skills/MCP/tools/network/limits as JSON);
// a thread row is one ephemeral container running an untrusted prompt
// under a launch-time snapshot of a profile. The broker token that
// lets the sandbox call the model is stored hashed (token_hash);
// destroying the sandbox flips state and revokes it instantly.
export const sandboxProfiles = sqliteTable(
  "sandbox_profiles",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    profile: text("profile").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("sandbox_profiles_user_name").on(table.userId, table.name),
  ],
)

export const sandboxThreads = sqliteTable(
  "sandbox_threads",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id"),
    profileId: text("profile_id"),
    profile: text("profile").notNull(),
    container: text("container").notNull(),
    network: text("network").notNull(),
    tokenHash: text("token_hash").notNull(),
    state: text("state").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    lastActiveAt: integer("last_active_at").notNull(),
  },
  (table) => [
    index("sandbox_threads_user").on(table.userId, table.state),
    index("sandbox_threads_session").on(table.sessionId),
  ],
)

// Authored custom skills accepted durably while OpenViking could not take
// the write (model quota 429 during its indexing calls, timeouts — #135
// cluster). The control plane serves read-back from this row and retries
// the upstream save on wake and on the next read, so an authored skill is
// never lost to an optional indexing step. Deleted once the save lands.
export const pendingSkills = sqliteTable(
  "pending_skills",
  {
    userId: text("user_id").notNull(),
    scope: text("scope").notNull().default("personal"),
    name: text("name").notNull(),
    previousName: text("previous_name").notNull().default(""),
    description: text("description").notNull(),
    body: text("body").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error").notNull().default(""),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.scope, table.name] }),
    index("pending_skills_user").on(table.userId, table.createdAt),
  ],
)

// Dashboard messages queued behind a running turn, persisted so the
// waiting list survives a reload or a closed browser (it used to live in
// dashboard state only). The control plane flushes the head of a
// session's queue when that session goes idle; `seq` orders the queue
// (enqueue appends past the max, promote jumps below the min) so
// created_at never has to break ties. `files` is the JSON of the joined
// files ({id, name, mime, url} with data: URLs) exactly as the composer
// would have sent them.
export const threadQueue = sqliteTable(
  "thread_queue",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    seq: integer("seq").notNull(),
    text: text("text").notNull(),
    files: text("files").notNull().default("[]"),
    // Wake provenance for internal returns (delegation/holder/interim):
    // council id, emission-time membership hash, subject, emittedAt. The
    // flush reads it to drop wakes for closed councils and banner stale
    // snapshots instead of replaying them as current (#238/#239).
    meta: text("meta"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("thread_queue_session").on(table.userId, table.sessionId, table.seq),
  ],
)

// One active batch or recent receipt per account. The phase applies to
// ids[done] and separates an uncertain DELETE from confirmed local cleanup.
export const threadDeletions = sqliteTable("thread_deletions", {
  userId: text("user_id").primaryKey(),
  id: text("id").notNull(),
  ids: text("ids", { mode: "json" }).$type<string[]>().notNull(),
  done: integer("done").notNull(),
  failed: text("failed", { mode: "json" }).$type<string[]>().notNull(),
  phase: text("phase", { enum: ["queued", "deleting", "cleanup"] }).notNull(),
  expiresAt: integer("expires_at"),
})

export const threadDirs = sqliteTable(
  "thread_dirs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    // Team project this folder's threads are about. Threads inherit it as
    // their project-memory scope unless they carry their own binding.
    projectId: text("project_id"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("thread_dirs_user_name").on(table.userId, table.name),
    index("thread_dirs_user").on(table.userId, table.createdAt),
  ],
)

export const threadDirAssignments = sqliteTable(
  "thread_dir_assignments",
  {
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    dirId: text("dir_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.sessionId] }),
    index("thread_dir_assignments_dir").on(table.userId, table.dirId),
  ],
)

// Server-persistent thread drafts synchronized over the /api/events WebSocket.
// Soft-tombstones (deleted_at != null) let offline/reconnecting clients drop
// drafts that were sent or discarded on another tab or device.
export const threadDrafts = sqliteTable(
  "thread_drafts",
  {
    userId: text("user_id").notNull(),
    id: text("id").notNull(),
    text: text("text").notNull().default(""),
    personaId: text("persona_id").notNull().default("assistant"),
    dirId: text("dir_id"),
    projectId: text("project_id"),
    unlimitedSteps: integer("unlimited_steps", { mode: "boolean" })
      .notNull()
      .default(false),
    sandboxProfile: text("sandbox_profile"),
    modelKey: text("model_key"),
    effort: text("effort"),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index("thread_drafts_user_updated").on(table.userId, table.updatedAt),
  ],
)

// Directories (labeled groups) for the skills/MCP catalog. Organization
// only — membership never changes what a persona allowlist enforces; the
// picker just expands a directory into names on save.
export const catalogDirs = sqliteTable(
  "catalog_dirs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    kind: text("kind", { enum: ["skill", "mcp"] }).notNull(),
    label: text("label").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("catalog_dirs_user_kind_label").on(
      table.userId,
      table.kind,
      table.label,
    ),
    index("catalog_dirs_user_kind").on(
      table.userId,
      table.kind,
      table.position,
    ),
  ],
)

// One directory per item per kind: the picker expands membership into the
// flat allowlist, so an item can only live in one labeled group.
export const catalogDirItems = sqliteTable(
  "catalog_dir_items",
  {
    userId: text("user_id").notNull(),
    kind: text("kind", { enum: ["skill", "mcp"] }).notNull(),
    name: text("name").notNull(),
    dirId: text("dir_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.kind, table.name] }),
    index("catalog_dir_items_dir").on(table.userId, table.dirId),
  ],
)

export const councils = sqliteTable(
  "councils",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("councils_user_name").on(table.userId, table.name),
    index("councils_user").on(table.userId, table.createdAt),
  ],
)

// Membership of a council: each row is one hidden worker: thread spawned by
// the desktop agent for the council. The session itself lives in opencode;
// this table only maps it into the group so the dashboard viewer can list it.
export const councilMembers = sqliteTable(
  "council_members",
  {
    councilId: text("council_id").notNull(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    role: text("role").notNull().default(""),
    briefAt: integer("brief_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.councilId, table.sessionId] }),
    index("council_members_user_session").on(table.userId, table.sessionId),
    index("council_members_user").on(table.userId, table.createdAt),
  ],
)

// Delegation watches: one row per delegated session (a council member or a
// persona teammate) recorded at thread creation so the control plane can wake
// the coordinating thread when the work finishes. wokenAt is set once the
// coordinator has been re-prompted and cleared (re-armed) when the subject
// starts working again; pending marks a wake that fired while the coordinator
// was busy and delivers on its next idle.
export const delegationWatches = sqliteTable(
  "delegation_watches",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    kind: text("kind", { enum: ["council", "persona"] }).notNull(),
    creatorSessionId: text("creator_session_id").notNull(),
    subjectSessionId: text("subject_session_id").notNull(),
    councilId: text("council_id"),
    createdAt: integer("created_at").notNull(),
    wokenAt: integer("woken_at"),
    pending: integer("pending", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    index("delegation_watches_recovery").on(table.wokenAt, table.pending, table.userId),
    index("delegation_watches_user_subject").on(
      table.userId,
      table.subjectSessionId,
    ),
    index("delegation_watches_user_creator").on(
      table.userId,
      table.creatorSessionId,
    ),
  ],
)

// Permission-scoped delivery into one existing ordinary chat (#134).
// The dashboard owner mints a one-use, expiring handle for that exact
// target session; only its SHA-256 hash is stored. Presenting the handle
// can prompt that one session — never read it or reach any other chat.
export const threadRelayGrants = sqliteTable(
  "thread_relay_grants",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    targetSessionId: text("target_session_id").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    remainingUses: integer("remaining_uses").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    lastUsedAt: integer("last_used_at"),
  },
  (table) => [
    index("thread_relay_grants_user_target").on(
      table.userId,
      table.targetSessionId,
      table.createdAt,
    ),
  ],
)

// A thread split ("New thread up to this message"): the branch, the thread
// its messages were forked from, and the message it ends at. `createdAt` is
// the split itself — a delegation watch created before it was handed over
// to the branch, one created after was started by the branch. The lineage
// (source → branch → branch of a branch) decides where council and teammate
// wakes go: the newest branch of a conversation coordinates them.
export const threadForks = sqliteTable(
  "thread_forks",
  {
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    sourceSessionId: text("source_session_id").notNull(),
    messageId: text("message_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.sessionId] }),
    index("thread_forks_user_source").on(table.userId, table.sourceSessionId),
  ],
)

export const cronJobs = sqliteTable(
  "cron_jobs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    message: text("message").notNull(),
    kind: text("kind", { enum: ["cron", "every", "at"] }).notNull(),
    cronExpr: text("cron_expr"),
    everySeconds: integer("every_seconds"),
    atMs: integer("at_ms"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    deleteAfterRun: integer("delete_after_run", { mode: "boolean" })
      .notNull()
      .default(false),
    sessionId: text("session_id"),
    createdAt: integer("created_at").notNull(),
    lastRunAt: integer("last_run_at"),
    nextRunAt: integer("next_run_at"),
    // Scheduler-only. The last claimed due time survives completion. The
    // dispatch ID stays set until the handler returns or recovery flags it.
    claimedDueAt: integer("claimed_due_at"),
    dispatchId: text("dispatch_id"),
    runCount: integer("run_count").notNull().default(0),
    lastError: text("last_error"),
    providerId: text("provider_id"),
    modelId: text("model_id"),
    personaId: text("persona_id"),
    runKind: text("run_kind", {
      enum: ["prompt", "script", "both", "auto", "post"],
    })
      .notNull()
      .default("prompt"),
    script: text("script"),
    // A deferred thread post (`ob-thread post ID --at`): the session the
    // stored message is delivered to when the job fires. Null for every
    // other run kind. At most one post job exists per (user, target).
    targetSessionId: text("target_session_id"),
  },
  (table) => [
    index("cron_user_due").on(table.userId, table.nextRunAt),
    index("cron_user_target").on(table.userId, table.targetSessionId),
  ],
)

export const improvements = sqliteTable(
  "improvements",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id"),
    kind: text("kind", { enum: ["bug", "friction", "feature"] }).notNull(),
    surface: text("surface", {
      enum: ["chat", "desktop", "nav", "cron", "persona", "config", "other"],
    }).notNull(),
    title: text("title").notNull(),
    detail: text("detail").notNull(),
    fingerprint: text("fingerprint").notNull(),
    hits: integer("hits").notNull().default(1),
    status: text("status", { enum: ["open", "done", "wontfix"] })
      .notNull()
      .default("open"),
    note: text("note"),
    plugin: text("plugin"),
    routedTo: text("routed_to", { enum: ["github", "marketplace"] }),
    issueUrl: text("issue_url"),
    externalId: text("external_id"),
    createdAt: integer("created_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
    resolvedAt: integer("resolved_at"),
  },
  (table) => [
    index("improvements_fingerprint_status").on(
      table.fingerprint,
      table.status,
    ),
    index("improvements_user_time").on(table.userId, table.createdAt),
  ],
)

export type GuardReviewContext = {
  pluginId: string
  issueId: string
  hits: number
  kind: string
  title: string
  detail: string
  checkoutPath: string
  revision: string
  viewDir?: string
}

export const cronNotices = sqliteTable(
  "cron_notices",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    jobId: text("job_id").notNull(),
    jobName: text("job_name").notNull(),
    runSessionId: text("run_session_id"),
    deliverySessionId: text("delivery_session_id"),
    runContext: text("run_context", { mode: "json" }).$type<{
      providerId: string | null
      modelId: string | null
      personaId: string | null
      guardReview?: GuardReviewContext
    }>(),
    summary: text("summary"),
    createdAt: integer("created_at").notNull(),
    viewedAt: integer("viewed_at"),
  },
  (table) => [index("cron_notices_user").on(table.userId, table.viewedAt)],
)

export type GuardQuestionSpec = {
  pluginId: string
  issueId: string
  hits: number
  issueKind: string
  issueTitle: string
  issueDetail: string
  verdict: "fix" | "no_fix"
  codeGrounded: boolean
  checkoutPath?: string
  revision?: string
  summary: string
  solution: string
  steps: string[]
  files: string[]
  verification: string
  reason?: string
}

export type QuestionSpec = {
  ui?: import("../../agent-ui").AgentUI
  kind: "approval" | "decision" | "information"
  title: string
  question: string
  context: string
  options: string[]
  recommended: number | null
  /** Server-defined choice of guidance or assistance for this task only. */
  helpMode?: "en" | "fr"
  /** The user's hands are needed on the agent's screen (a sign-in, a human
   * check): the answer says whether they did it. */
  screen?: boolean
  /** Server-issued, public description only. No form answers or cookies. */
  signIn?: {
    chrome?: boolean
    /** Host-selected service in the regular conversation browser. */
    desktop?: string
    origin: string
    report: string
    recovery?: string
  }
  /** Server-constructed Plugin Guard triage proposal & action contract. */
  guard?: GuardQuestionSpec
}

export const agentQuestions = sqliteTable(
  "agent_questions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    source: text("source").notNull(),
    runId: text("run_id").notNull(),
    messageId: text("message_id").notNull(),
    label: text("label").notNull(),
    threadId: text("thread_id").notNull(),
    spec: text("spec", { mode: "json" }).$type<QuestionSpec>().notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    shownAt: integer("shown_at"),
    state: text("state", {
      enum: [
        "pending",
        "answered",
        "rejected",
        "expired",
        "sending",
        "resumed",
        "failed",
      ],
    })
      .notNull()
      .default("pending"),
    answer: text("answer"),
    answeredAt: integer("answered_at"),
    sentAt: integer("sent_at"),
  },
  (t) => [
    index("questions_inbox").on(t.userId, t.state),
    index("questions_delivery").on(t.source, t.state, t.expiresAt),
    uniqueIndex("questions_turn").on(t.source, t.runId, t.messageId),
  ],
)

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    path: text("path").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("projects_user").on(table.userId),
    uniqueIndex("projects_user_name").on(table.userId, table.name),
  ],
)

export const installedPlugins = sqliteTable(
  "installed_plugins",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    frameRevision: text("frame_revision").notNull().default(""),
    version: text("version").notNull(),
    manifest: text("manifest").notNull(),
    readme: text("readme"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    applied: text("applied").notNull().default("{}"),
    source: text("source").notNull().default("marketplace"),
    localPath: text("local_path"),
    latestVersion: text("latest_version"),
    latestCheckedAt: integer("latest_checked_at"),
    webhookToken: text("webhook_token"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("installed_plugins_user").on(table.userId),
    index("installed_plugins_enabled_user").on(table.enabled, table.userId),
    uniqueIndex("installed_plugins_user_plugin").on(
      table.userId,
      table.pluginId,
    ),
  ],
)

export const pluginSettings = sqliteTable(
  "plugin_settings",
  {
    userId: text("user_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.pluginId, table.key] }),
  ],
)

// Per-user layout of the plugin dashboard home screen (page order, folders).
// Stored as one JSON blob; keys are tab keys "pluginId:tabId" and stale keys
// are simply ignored until the plugin comes back.
export const dashboardLayouts = sqliteTable("dashboard_layouts", {
  userId: text("user_id").primaryKey(),
  layout: text("layout").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

export const workspaceMedia = sqliteTable(
  "workspace_media",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    messageId: text("message_id").notNull(),
    path: text("path").notNull(),
    mime: text("mime").notNull(),
    bytes: integer("bytes").notNull(),
    /** Pixel size read from the image header; null for other media or older rows. */
    width: integer("width"),
    height: integer("height"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("workspace_media_message_path").on(table.messageId, table.path),
    index("workspace_media_session").on(table.userId, table.sessionId),
    index("workspace_media_created").on(table.createdAt),
  ],
)

export const watchdogFindings = sqliteTable(
  "watchdog_findings",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id"),
    source: text("source", {
      enum: ["prompt", "response", "tool_input", "tool_output"],
    }).notNull(),
    category: text("category", {
      enum: [
        "prompt_injection",
        "secret_exfiltration",
        "dangerous_command",
        "credential_access",
        "malicious_content",
        "other",
      ],
    }).notNull(),
    severity: text("severity", {
      enum: ["info", "low", "medium", "high"],
    }).notNull(),
    title: text("title").notNull(),
    detail: text("detail").notNull(),
    fingerprint: text("fingerprint").notNull(),
    hits: integer("hits").notNull().default(1),
    status: text("status", { enum: ["new", "reviewed", "dismissed"] })
      .notNull()
      .default("new"),
    verdict: text("verdict"),
    action: text("action", { enum: ["none", "alerted", "stopped"] })
      .notNull()
      .default("alerted"),
    createdAt: integer("created_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
  },
  (table) => [
    index("watchdog_findings_user_time").on(table.userId, table.createdAt),
    index("watchdog_findings_fingerprint").on(table.userId, table.fingerprint),
  ],
)

export const mediaAlbums = sqliteTable(
  "media_albums",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    sessionId: text("session_id"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("media_albums_user_name").on(table.userId, table.name),
    uniqueIndex("media_albums_user_session").on(table.userId, table.sessionId),
    index("media_albums_user").on(table.userId, table.createdAt),
  ],
)

export const mediaItems = sqliteTable(
  "media_items",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    albumId: text("album_id").notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    title: text("title").notNull(),
    mime: text("mime").notNull(),
    bytes: integer("bytes").notNull(),
    sha256: text("sha256").notNull(),
    sourcePath: text("source_path").notNull(),
    sessionId: text("session_id"),
    messageId: text("message_id"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("media_items_album_sha").on(table.albumId, table.sha256),
    uniqueIndex("media_items_message_path").on(
      table.messageId,
      table.sourcePath,
    ),
    index("media_items_album").on(table.albumId, table.createdAt),
    index("media_items_user").on(table.userId),
    index("media_items_created").on(table.createdAt),
  ],
)

export const teamKeys = sqliteTable("team_keys", {
  slug: text("slug").primaryKey(),
  apiKey: text("api_key"),
  accountId: text("account_id"),
  gatewayId: text("gateway_id"),
  gatewayToken: text("gateway_token"),
  gatewaySlug: text("gateway_slug"),
  baseUrl: text("base_url"),
  updatedAt: integer("updated_at").notNull(),
})

export const userQuotas = sqliteTable("user_quotas", {
  userId: text("user_id").primaryKey(),
  weeklyTokens: integer("weekly_tokens"),
  updatedAt: integer("updated_at").notNull(),
})

export const vikingProjects = sqliteTable(
  "viking_projects",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    visibility: text("visibility", { enum: ["restricted", "company"] })
      .notNull()
      .default("restricted"),
    accountId: text("account_id").notNull().unique(),
    createdBy: text("created_by"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    archivedAt: integer("archived_at"),
  },
  (table) => [index("viking_projects_updated").on(table.updatedAt)],
)

export const vikingProjectMembers = sqliteTable(
  "viking_project_members",
  {
    projectId: text("project_id").notNull(),
    userId: text("user_id").notNull(),
    role: text("role", { enum: ["viewer", "editor", "admin"] })
      .notNull()
      .default("editor"),
    addedBy: text("added_by"),
    addedAt: integer("added_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.userId] }),
    index("viking_project_members_user").on(table.userId),
  ],
)

export const threadVikingProjects = sqliteTable(
  "thread_viking_projects",
  {
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    projectId: text("project_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.sessionId] }),
    index("thread_viking_projects_project").on(table.projectId),
  ],
)

// Code stays in the control snapshot, never in an installed plugin's payload.
export const workerBundles = sqliteTable(
  "worker_bundles",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    digest: text("digest").notNull(),
    payload: text("payload").notNull(),
    phase: text("phase", { enum: ["staged", "active", "previous"] }).notNull(),
    parentRevision: text("parent_revision"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("worker_bundle_slot").on(
      table.userId,
      table.pluginId,
      table.phase,
    ),
  ],
)

export const workerDeployments = sqliteTable("worker_deployments", {
  installationId: text("installation_id").primaryKey(),
  bundleId: text("bundle_id").notNull(),
  revision: text("revision").notNull(),
  authority: text("authority"),
  endpointDigest: text("endpoint_digest"),
})

export const workerGrants = sqliteTable(
  "worker_grants",
  {
    grantId: text("grant_id").notNull().default(""),
    consumer: text("consumer").notNull(),
    consumerRevision: text("consumer_revision").notNull(),
    provider: text("provider").notNull(),
    providerRevision: text("provider_revision").notNull(),
    binding: text("binding").notNull(),
    operation: text("operation").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.consumer, table.binding, table.operation] }),
  ],
)

// Each reservation covers a full private DB ceiling, independent of grants.
export const workerLedgers = sqliteTable("worker_ledgers", {
  installation: text("installation").primaryKey(),
  userId: text("user_id").notNull(),
  tableName: text("table_name").notNull(),
  contract: text("contract").notNull().default("orders.v1"),
})

// Host-private rooms. A non-null peak belongs to the version 2 state and event.
export const workerRooms = sqliteTable(
  "worker_rooms_v1",
  {
    installation: text("installation").notNull(),
    room: text("room").notNull(),
    generation: text("generation").notNull(),
    count: integer("count").notNull(),
    sequence: integer("sequence").notNull(),
    peak: integer("peak"),
    period: text("period"),
    revision: text("revision"),
    floor: integer("floor").notNull(),
    alarms: integer("alarms", { mode: "boolean" }).notNull(),
    stateVersion: integer("state_version").notNull().default(1),
    canDecrement: integer("can_decrement", { mode: "boolean" })
      .notNull()
      .default(false),
  },
  (t) => [primaryKey({ columns: [t.installation, t.room] })],
)

export const workerRoomLog = sqliteTable(
  "worker_room_log_v1",
  {
    installation: text("installation").notNull(),
    room: text("room").notNull(),
    sequence: integer("sequence").notNull(),
    peak: integer("peak"),
    actor: text("actor").notNull(),
    period: text("period").notNull(),
    eventId: text("event_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    count: integer("count").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.installation, t.room, t.sequence] }),
    uniqueIndex("room_receipt").on(
      t.installation,
      t.room,
      t.actor,
      t.period,
      t.eventId,
    ),
    index("room_expiry").on(t.installation, t.createdAt),
    index("room_expiry_global").on(t.createdAt),
  ],
)

export const workerRoomUsage = sqliteTable(
  "worker_room_usage_v1",
  {
    scope: text("scope").primaryKey(),
    entries: integer("entries").notNull(),
  },
  (t) => [check("room_usage_nonnegative", sql`${t.entries} >= 0`)],
)

export const workerRoomAlarms = sqliteTable(
  "worker_room_alarms_v1",
  {
    installation: text("installation").notNull(),
    room: text("room").notNull(),
    generation: text("generation").notNull(),
    delivery: text("delivery").notNull(),
    actor: text("actor").notNull(),
    revision: text("revision").notNull(),
    period: text("period").notNull(),
    effect: text("effect").notNull(),
    due: integer("due").notNull(),
    attempts: integer("attempts").notNull(),
    status: text("status", {
      enum: ["scheduled", "paused", "failed"],
    }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.installation, t.room] }),
    index("room_due").on(t.actor, t.status, t.due),
  ],
)

// Static deployments have their own owner key. No plugin, service grant or
// desktop installation is required to retain a site and its immutable files.
export const hostedSites = sqliteTable(
  "hosted_sites",
  {
    id: text("id").primaryKey(),
    owner: text("owner")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    generation: integer("generation").notNull(),
    active: text("active"),
    public: integer("public", { mode: "boolean" }).notNull(),
    tokenDigest: text("token_digest"),
  },
  (t) => [index("hosted_sites_owner").on(t.owner)],
)

export const siteBuilds = sqliteTable(
  "site_builds",
  {
    id: text("id").primaryKey(),
    site: text("site")
      .notNull()
      .references(() => hostedSites.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    digest: text("digest").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    spaFallback: integer("spa_fallback", { mode: "boolean" }).notNull(),
    lastPromotion: integer("last_promotion"),
  },
  (t) => [index("site_builds_site").on(t.site)],
)

export const siteFiles = sqliteTable(
  "site_files",
  {
    build: text("build")
      .notNull()
      .references(() => siteBuilds.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    digest: text("digest").notNull(),
    bytes: blob("bytes", { mode: "buffer" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.build, t.path] })],
)

// A reservation is independent of any particular build. The random claim
// identity changes when a hostname is detached and later reclaimed.
export const siteDomains = sqliteTable(
  "site_domains",
  {
    id: text("id").primaryKey(),
    site: text("site")
      .notNull()
      .references(() => hostedSites.id, { onDelete: "cascade" }),
    host: text("host").notNull().unique(),
    proof: text("proof").notNull(),
    status: text("status", {
      enum: ["pending", "active", "renewal-failed", "suspended"],
    }).notNull(),
    createdAt: integer("created_at").notNull(),
    checkedAt: integer("checked_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    releaseAt: integer("release_at").notNull(),
    epoch: text("epoch").notNull(),
  },
  (t) => [index("site_domains_site").on(t.site)],
)

export const siteViewers = sqliteTable(
  "site_viewers",
  {
    site: text("site")
      .notNull()
      .references(() => hostedSites.id, { onDelete: "cascade" }),
    viewer: text("viewer")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.site, t.viewer] }),
    index("site_viewers_user").on(t.viewer),
  ],
)

export const siteAudit = sqliteTable(
  "site_audit",
  {
    site: text("site")
      .notNull()
      .references(() => hostedSites.id, { onDelete: "cascade" }),
    at: integer("at").notNull(),
    event: text("event").notNull(),
    host: text("host"),
  },
  (t) => [index("site_audit_site").on(t.site)],
)

// No Worker source belongs in site_files, the visitor-readable asset inventory.
export const sitePrograms = sqliteTable("site_programs", {
  build: text("build")
    .primaryKey()
    .references(() => siteBuilds.id, { onDelete: "cascade" }),
  metadata: text("metadata").notNull(),
  source: text("source").notNull(),
})

// The notes binding exposes this single, operator-seeded projection.
export const siteNotes = sqliteTable("site_notes", {
  site: text("site")
    .primaryKey()
    .references(() => hostedSites.id, { onDelete: "cascade" }),
  notes: text("notes").notNull(),
})

// Version one has a single room named "main" per site. Revisions change
// authorization, but promoting or rolling back a build never rewinds state.
export const siteRooms = sqliteTable("site_rooms", {
  site: text("site")
    .primaryKey()
    .references(() => hostedSites.id, { onDelete: "cascade" }),
  sequence: integer("sequence").notNull(),
  count: integer("count").notNull(),
  cursorKey: text("cursor_key").notNull(),
})

export const siteRoomEvents = sqliteTable(
  "site_room_events",
  {
    site: text("site")
      .notNull()
      .references(() => siteRooms.site, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    count: integer("count").notNull(),
    receipt: text("receipt").notNull(),
    amount: integer("amount").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.site, t.sequence] }),
    uniqueIndex("site_room_receipt").on(t.site, t.receipt),
  ],
)

// Keep large browser bundles off the installed-plugin list and its hot read path.
export const chatRendererFiles = sqliteTable(
  "chat_renderer_files",
  {
    installId: text("install_id").notNull(),
    source: text("source").notNull(),
    content: text("content").notNull(),
  },
  (table) => [primaryKey({ columns: [table.installId, table.source] })],
)

// Infrastructure identifiers are opaque. These rows confer no authority to
// connect to a node, launch an image or attach storage.
export const placementNodes = sqliteTable("placement_nodes", {
  id: text("id").primaryKey(),
  region: text("region").notNull(),
  kinds: text("kinds", { mode: "json" }).$type<string[]>().notNull(),
  cpuMillis: integer("cpu_millis").notNull(),
  memoryMiB: integer("memory_mib").notNull(),
  diskMiB: integer("disk_mib").notNull(),
  volumeSlots: integer("volume_slots").notNull(),
  draining: integer("draining", { mode: "boolean" }).notNull().default(false),
})

export const placementQuotas = sqliteTable("placement_quotas", {
  kind: text("kind").primaryKey(),
  total: integer("total").notNull(),
  perOwner: integer("per_owner").notNull(),
})

// Host-local Team projects are shared mounts, never exclusive desktop volumes.
export type TeamDesktopStorage = {
  home: string
  usrLocal: string
  personalMemory: string | null
  memoryMode: "personal" | "managed" | "external"
  projects: { projectId: string; volume: string; readOnly: boolean }[]
}

export const placements = sqliteTable(
  "placements",
  {
    generation: text("generation").primaryKey(),
    node: text("node")
      .notNull()
      .references(() => placementNodes.id),
    kind: text("kind").notNull(),
    workload: text("workload").notNull(),
    owner: text("owner").notNull(),
    cpuMillis: integer("cpu_millis").notNull(),
    memoryMiB: integer("memory_mib").notNull(),
    diskMiB: integer("disk_mib").notNull(),
    volumes: text("volumes", { mode: "json" }).$type<string[]>().notNull(),
    region: text("region").notNull(),
    teamStorage: text("team_storage", { mode: "json" }).$type<TeamDesktopStorage>(),
    pinnedNode: text("pinned_node"),
    revision: integer("revision").notNull().default(0),
    desired: text("desired", {
      enum: ["running", "sleeping", "stopped"],
    }).notNull(),
    observed: text("observed", {
      enum: [
        "pending",
        "running",
        "partial",
        "inactive",
        "sleeping",
        "stopped",
        "removed",
      ],
    }).notNull(),
  },
  (t) => [
    uniqueIndex("placements_active")
      .on(t.kind, t.workload)
      .where(sql`${t.observed} <> 'removed'`),
  ],
)

// A pending move holds capacity on the destination. Only the original
// placement owns the workload, quota and volume IDs until commit.
export const desktopMoves = sqliteTable(
  "desktop_moves",
  {
    generation: text("generation").primaryKey(),
    source: text("source").notNull().references(() => placements.generation),
    node: text("node").notNull(),
    revision: integer("revision").notNull(),
    owner: text("owner").notNull(),
    destination: text("destination").notNull().references(() => placementNodes.id),
    home: text("home").notNull(),
    usrLocal: text("usr_local").notNull(),
    personalMemory: text("personal_memory"),
    state: text("state", { enum: ["reserved", "committed", "cancelled"] }).notNull(),
  },
  (t) => [
    uniqueIndex("desktop_moves_reserved").on(t.source).where(sql`${t.state} = 'reserved'`),
  ],
)

// One outstanding provider lifecycle in the initial scaling pilot. Retain
// completed operations to reject reuse of a provider ID or placement node.
export const scalingNodes = sqliteTable(
  "scaling_nodes",
  {
    node: text("node").primaryKey(),
    policy: text("policy").notNull(),
    machine: text("machine").unique(),
    phase: text("phase", {
      enum: ["starting", "ready", "draining", "deleting", "removed"],
    }).notNull(),
    slot: integer("slot").notNull().default(1),
  },
  (t) => [
    check("scaling_single_slot", sql`${t.slot} = 1`),
    uniqueIndex("scaling_in_progress")
      .on(t.slot)
      .where(sql`${t.phase} <> 'removed'`),
  ],
)

// Non-secret metadata and cached quota snapshots for multi-account OAuth
// profiles. Encrypted OAuth tokens live exclusively in ProtectedVault.
export const providerOauthAccounts = sqliteTable(
  "provider_oauth_accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    scope: text("scope", { enum: ["personal", "team"] }).notNull(),
    provider: text("provider", {
      enum: ["openai", "codex", "claude-code", "antigravity"],
    }).notNull(),
    label: text("label").notNull(),
    accountHint: text("account_hint"),
    identityHash: text("identity_hash").notNull(),
    planType: text("plan_type"),
    active: integer("active", { mode: "boolean" }).notNull().default(false),
    revision: text("revision").notNull(),
    status: text("status").notNull().default("unknown"),
    usageJson: text("usage_json"),
    lastPollAt: integer("last_poll_at"),
    backoffUntil: integer("backoff_until"),
    lastErrorCode: text("last_error_code"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (table) => [
    uniqueIndex("provider_oauth_accounts_one_active")
      .on(table.userId, table.scope, table.provider)
      .where(sql`${table.active} = 1`),
    index("provider_oauth_accounts_owner_provider").on(
      table.userId,
      table.scope,
      table.provider,
    ),
    uniqueIndex("provider_oauth_accounts_identity").on(
      table.userId,
      table.scope,
      table.provider,
      table.identityHash,
    ),
  ],
)

// Chrome cookies stay in the desktop home. Only a random directory key,
// owner-provided label and the last human review are known to control.
export const chromeProfiles = sqliteTable(
  "chrome_profiles",
  {
    userId: text("user_id").notNull(),
    id: text("id").notNull(),
    nonce: text("nonce").notNull(),
    label: text("label").notNull(),
    normalized: text("normalized").notNull(),
    revision: integer("revision").notNull(),
    state: text("state", {
      enum: ["pending", "ready", "review", "unavailable", "deleting"],
    }).notNull(),
    checkedAt: integer("checked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    uniqueIndex("chrome_profile_label").on(t.userId, t.normalized),
  ],
)

// Stopping a screen clears thread_screens, but retains the selection.
export const chromeBindings = sqliteTable(
  "chrome_bindings",
  {
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    selected: text("selected").notNull(),
    generation: integer("generation").notNull(),
    epoch: text("epoch").notNull(),
    phase: text("phase", {
      enum: ["switching", "login", "live", "idle", "blocked", "paused"],
    }).notNull(),
    operationId: text("operation_id"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.sessionId] }),
    uniqueIndex("chrome_profile_writer")
      .on(t.userId, t.selected)
      .where(
        sql`selected NOT IN ('default','paused') AND phase NOT IN ('idle','paused')`,
      ),
  ],
)

export const chromeOperations = sqliteTable(
  "chrome_operations",
  {
    userId: text("user_id").notNull(),
    id: text("id").notNull(),
    sessionId: text("session_id").notNull(),
    source: text("source").notNull(),
    target: text("target").notNull(),
    generation: integer("generation").notNull(),
    fingerprint: text("fingerprint").notNull(),
    purpose: text("purpose").notNull(),
    state: text("state", {
      enum: ["reserved", "login", "complete", "failed"],
    }).notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
)
