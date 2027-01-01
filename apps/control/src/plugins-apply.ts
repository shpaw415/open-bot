import { createHash as configurationHash } from "node:crypto"
import { recoverReactFiles } from "./plugin-react-recovery"
import {
  checkDesktopRuntime,
  reactFiles,
  reactName,
  reactServerName,
  reactReceipt,
} from "./plugin-react"
import type {
  CronJob,
  Db,
  InstalledPlugin,
  PluginAppliedLog,
  User,
} from "@open-bot/db"
import {
  configIsSecret,
  compareApiVersion,
  type PluginManifest,
  pageLifecycle,
  pluginCompatibilityIssue,
  validatePluginManifest,
} from "@open-bot/plugin-kit"
import {
  cleanupGuardJobReviews,
  cleanupGuardSharedThread,
  GUARD_JOB_RE,
  nextRunMs,
} from "./cron"
import { wakeDesktop } from "./desktop-wake"
import { syncInference } from "./plugin-providers"
import {
  desktopPhase,
  pluginSetupDone,
  pluginSetupInFlight,
  endpoint,
  ensurePluginAgentsMd,
  type PluginToolFile,
  pluginAgentsMdPath,
  prunePluginTools,
  removeAllPluginTools,
  removePluginTools,
  restartOpencode,
  runPluginInitCommands,
  syncOpencodePlugin,
  syncPluginAgentsMd,
  syncPluginAuth,
  syncPluginConfigGuide,
  syncPluginTools,
  writeVikingSkillFile,
} from "./docker"
import {parseTour} from '../../../packages/plugin-kit/src/tours'
import { HttpError, RetryableError } from "./http-error"
import {
  assertChange,
  automaticUpdateAllowed,
  checkpoint,
  type Checkpoint,
  type Edge,
  dependencyOrder,
  installedGraph,
  isWorkerInstall,
  saveDependencies,
} from "./plugin-dependencies"
import {
  frozenPlugin,
  managedPlugin,
  type ManagedPlugin,
  packSync,
  saveManagedPlugin,
} from "./pack-plugin-state"
import { revokePluginServices } from "./plugin-services/grants"
import { freezeWorkers } from "./plugin-services/policy"
import { personalMutation } from "./pack-state"
import { keyVaultSpecById } from "./key-vault"
import { instanceLanguage } from "./language"
import {
  connectMcpServers,
  disconnectMcpServers,
  readMcpConfig,
  validateMcpMap,
  withDefaultMcpPath,
} from "./mcp"
import { skillCatalog } from "./personas"
import {
  extractPluginFilesAsync,
  fetchPluginArtifact,
  PLUGIN_UI_FILE_NAME,
} from "./plugin-artifact"
import { deletePluginDatabase } from "./plugin-db"
import { dispatchPluginLifecycle } from "./plugin-hooks"
import type { InstallProgress } from "./plugin-install-receipts"
import {
  readLocalPluginConfigGuide,
  readLocalPluginFiles,
} from "./plugin-local"
import { reconcilePluginNames } from "./plugin-names"
import { pluginOwnership } from "./plugin-ownership"
import {
  launchPluginPageServer,
  PAGE_INSTALL_WAIT_MAX_MS,
  type PluginPageStartStatus,
  pluginPageRuntime,
  removePluginPageLog,
  restartPluginPageServer,
  stopPluginPageServer,
  withPluginPageUpdate,
} from "./plugin-pages"
import { discardSnapshot } from "./plugin-revision"
import { flushPendingSkills, type SkillScopeTarget } from "./skills-routes"
import { sharedVikingActive } from "./team"
import {
  accessibleVikingProjects,
  canWriteCompanySpace,
  resolveUserProjectAccess,
} from "./viking-projects"
import { createVikingSkills, skillFileContent } from "./viking-skills"
import {
  resolveVikingTargetForUser,
  vikingPersonalSkillsRoot,
} from "./viking-target"
import { COMPANY_ACCOUNT_ID } from "./viking-uri"
import { vikingUserKey } from "./viking-user"

const INIT_OUTPUT_LIMIT = 8 * 1024

// Non-blocking apply-time check: a declared persona skill name that resolves
// nowhere (desktop seed dir, OpenViking, or a plugin-installed skill), or an
// MCP server name that is not configured on the desktop, lands in
// applied.warnings on the install log. Never blocks — the name may be meant
// for a skill or server the user installs later.
async function personaSkillScopeWarnings(
  db: Db,
  user: User,
  manifest: PluginManifest,
): Promise<string[]> {
  const declared = (manifest.personas ?? []).filter(
    (persona) => persona.skills?.length || persona.mcp?.length,
  )
  if (declared.length === 0) return []
  const catalog = await skillCatalog(db, user.id)
  const known = new Set(catalog.skills.map((skill) => skill.name))
  // The incoming skills are written after this check. Actual sync failures
  // have their own warnings, independent of whether a name is declared.
  for (const skill of manifest.skills ?? []) known.add(skill.name)
  for (const name of pluginOwnership(db, user.id).skillByName.keys())
    known.add(name)
  const warnings: string[] = []
  for (const persona of declared) {
    for (const name of persona.skills ?? []) {
      if (!known.has(name))
        warnings.push(
          `persona "${persona.name}" allows unknown skill "${name}"`,
        )
    }
    if (persona.mcp?.length) {
      const servers = new Set(
        Object.keys(await readMcpConfig(user.id).catch(() => ({}))),
      )
      for (const name of persona.mcp) {
        if (!servers.has(name))
          warnings.push(
            `persona "${persona.name}" allows unknown MCP server "${name}"`,
          )
      }
    }
  }
  return warnings
}

// OpenViking pathlocks are held briefly by a previous op; an immediate
// follow-up (remove → reinstall) can hit "lock acquire timed out". Retry the
// transient failures with a small backoff instead of failing the whole apply.
const VIKING_RETRY_DELAYS_MS = [300, 900]

function isTransientVikingError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /lock|timed out|not reachable|ECONNREFUSED|50[234]/i.test(message)
}

export async function withVikingRetries<T>(
  run: () => Promise<T>,
  delays: number[] = VIKING_RETRY_DELAYS_MS,
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) {
      const delay = delays[attempt - 1]
      if (delay === undefined) throw lastError
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    try {
      return await run()
    } catch (error) {
      lastError = error
      if (!isTransientVikingError(error)) throw error
    }
  }
}

function initLogEntry(result: {
  ran: boolean
  ok: boolean
  output: string
}): PluginAppliedLog["init"] {
  if (!result.ran) return undefined
  return {
    ranAt: Date.now(),
    ok: result.ok,
    output: result.output.slice(0, INIT_OUTPUT_LIMIT),
  }
}

export type MarketplaceEntry = {
  id: string
  version: string
  status: "pending" | "approved" | "rejected"
  manifest: PluginManifest
  readme: string | null
  downloads: number
}

export const dependencyInstall = Symbol("validated dependency plan")
export type PluginInstallOptions = {
  [dependencyInstall]?: {
    approved: Edge[]
    rollback?: boolean
    previous?: Checkpoint
  }
  configurationReviewed?: boolean
  automaticFrom?: string
  [packSync]?: ManagedPlugin
  reactPin?: string
  guide?: string | null
  // Pinned dashboard release. null denotes a manifest-only release.
  archive?: string | null
  requireManifestMatch?: boolean
  configGuideSha256?: string | null
  artifactMeta?: PluginAppliedLog["artifact"]
  localSnapshot?: string
  review?: PluginAppliedLog["review"]
  settings?: Record<string, string>
  source?: "marketplace" | "local"
  localPath?: string | null
  files?: PluginToolFile[]
  progress?: InstallProgress
}

export async function ensureAgentDesktop(user: User, db: Db) {
  if (user.disabled) throw new Error("account disabled")
  const desktop = db.desktop(user.id)
  if (!desktop) throw new Error("desktop record missing")
  return desktop
}

async function vikingSkills(
  user: User,
  db: Db,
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
  const desktop = await ensureAgentDesktop(user, db)
  const base = await endpoint(user.id, "viking", 1933)
  return createVikingSkills(base, vikingUserKey(desktop.vikingKey))
}

export async function flushPendingVikingSkills(db: Db, userId: string) {
  const user = db.userById(userId)
  if (!user) return
  return await flushPendingSkills(db, user, (options) =>
    vikingSkills(user, db, options?.scope),
  )
}

export async function drainPendingVikingSkills(
  db: Db,
  onSynced?: (userId: string) => void,
) {
  const shared = sharedVikingActive(db)
  for (const userId of db.pendingSkillUserIds()) {
    try {
      if (
        (shared || (await desktopPhase(userId)) === "running") &&
        (await flushPendingVikingSkills(db, userId))
      )
        onSynced?.(userId)
    } catch {
      // The authored row remains durable for the next pass.
    }
  }
}

// Re-mirrors every OpenViking skill to the desktop disk on wake, so skills
// installed before the mirror existed (or written while a mirror write
// failed) become loader-discoverable without a reinstall (#15/#19).
export async function resyncVikingSkillFiles(db: Db, userId: string) {
  const user = db.userById(userId)
  if (!user) return
  const scopes: SkillScopeTarget[] = [{ kind: "personal" }]
  if (sharedVikingActive(db)) {
    scopes.push({ kind: "company" })
    for (const access of accessibleVikingProjects(db, user, false)) {
      scopes.push({
        kind: "project",
        slug: access.project.slug,
        accountId: access.project.accountId,
      })
    }
  }
  const seen = new Set<string>()
  for (const scope of scopes) {
    const skills = await vikingSkills(user, db, scope).catch(() => null)
    if (!skills) continue
    for (const summary of await skills.list().catch(() => [])) {
      if (seen.has(summary.name)) continue
      const detail = await skills.get(summary.name).catch(() => null)
      if (detail) {
        seen.add(summary.name)
        await writeVikingSkillFile(
          userId,
          detail.name,
          skillFileContent(detail),
        )
      }
    }
  }
}

export function pluginSettingsFor(
  manifest: PluginManifest,
  existing: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const config of manifest.configs ?? []) {
    out[config.key] = existing[config.key] ?? config.def
  }
  return out
}

// The installed file, CLI and settings dialog all need the same distinction
// between a pack default and a personal override.
export function effectivePluginSettings(
  settings: Record<string, string>,
  personal: Set<string>,
  managed?: ManagedPlugin | null,
) {
  if (!managed?.settings || managed.retired) return settings
  const effective = { ...settings }
  for (const [field, rule] of Object.entries(managed.settings)) {
    if (rule.mode === "enforced" || !personal.has(field)) effective[field] = rule.value
  }
  return effective
}

export function pluginConfigPayload(
  db: Db,
  userId: string,
  manifest: PluginManifest,
  settings: Record<string, string>,
  managed=managedPlugin(db,userId,manifest.id),
): Record<string, unknown> {
  if (managed?.settings && !managed.retired) {
    const personal = new Set(db.pluginSettings(userId, manifest.id).map((s) => s.key))
    settings = effectivePluginSettings(settings, personal, managed)
  }
  const payload: Record<string, unknown> = {
    settings,
    // Host-wide UI language (Config tab). Every plugin gets it so pages,
    // tools, and mentions localize without shipping their own selector.
    language: instanceLanguage(db),
  }
  // Both access levels reach the desktop config: a vaultCreate-only plugin
  // (the common case — the agent fills its own keys) reads the same
  // vault.<slug> section the skill docs promise, not just vaultRead plugins.
  const slugs = new Set([
    ...(manifest.permissions?.vaultCreate ?? []),
    ...(manifest.permissions?.vaultRead ?? []),
  ])
  if (slugs.size > 0) {
    const vault: Record<string, unknown> = {}
    for (const slug of slugs) {
      const key = db.getUserKey(userId, slug)
      if (key?.apiKey) {
        vault[slug] = {
          apiKey: key.apiKey,
          accountId: key.accountId,
          baseUrl: key.baseUrl,
        }
      }
    }
    payload.vault = vault
  }
  return payload
}

// Resolves the manifest's payload files into installable binaries by pulling
// the reviewed release tarball from the marketplace. `userId` selects whose
// marketplace key the fetch rides (paid-plugin licenses). A manifest with
// dashboard.pages.ui additionally gets the bundled standalone HTML appended
// (PLUGIN_UI_FILE_NAME) — the frozen install then serves one self-contained
// file instead of needing relative frontend structure.
type ResolvedArchivePayload = {
  files: PluginToolFile[]
  configGuide?: string | null
  artifactMeta?: PluginAppliedLog["artifact"]
}

async function resolvePluginFiles(
  db: Db,
  userId: string,
  pluginId: string,
  version: string,
  manifest: PluginManifest,
  archive?: string | null,
  requireManifestMatch?: boolean,
  configGuideSha256?: string | null,
  artifactPin?: PluginAppliedLog["artifact"],
  includeConfigGuide = false,
  recovery?: { reactPin?: string; marketplace: boolean },
): Promise<ResolvedArchivePayload> {
  const declared = manifest.files ?? []
  const ui = manifest.dashboard?.pages?.ui ?? null
  const pageEntry = manifest.dashboard?.pages?.entry ?? null
  let path = archive
  let mustMatchManifest = Boolean(requireManifestMatch)
  let guideSha = configGuideSha256
  let artifactMeta = artifactPin
  if (declared.length === 0 && !ui && !mustMatchManifest && !includeConfigGuide) {
    return { files: [] }
  }
  if (path === null) {
    return { files: [], ...(includeConfigGuide ? { configGuide: null } : {}) }
  }
  if (!path) {
    let fetched
    try {
      fetched = await installedArchive(
        db,
        userId,
        pluginId,
        version,
        manifest.repo,
        artifactPin?.sha256,
      )
    } catch (error) {
      if (
        declared.length === 0 &&
        !ui &&
        !mustMatchManifest &&
        error instanceof HttpError &&
        (error.code === "marketplace_unconfigured" || error.status === 404)
      ) {
        return { files: [], configGuide: null }
      }
      throw error
    }
    path = fetched.tarballPath
    if (fetched.source === "github_release") mustMatchManifest = true
    if (guideSha === undefined && fetched.configGuideSha256 !== undefined) {
      guideSha = fetched.configGuideSha256
    }
    if (fetched.sha256 && /^[0-9a-f]{64}$/i.test(fetched.sha256)) {
      artifactMeta = {
        sha256: fetched.sha256.toLowerCase(),
        source: fetched.source ?? "marketplace_r2",
        ...(guideSha !== undefined ? { configGuideSha256: guideSha } : {}),
      }
    }
  }
  const extracted = await extractPluginFilesAsync(path, declared, ui, pageEntry, {
    expectedManifest: manifest,
    reactPin: recovery?.reactPin,
    restoreMarketplacePayload: recovery?.marketplace,
    requireManifestMatch: mustMatchManifest,
    includeConfigGuide,
    ...(guideSha !== undefined ? { configGuideSha256: guideSha } : {}),
  })
  return {
    files: extracted.files,
    ...(includeConfigGuide ? { configGuide: extracted.configGuide } : {}),
    ...(artifactMeta ? { artifactMeta } : {}),
  }
}

async function installedArchive(
  db: Db,
  userId: string,
  id: string,
  version: string,
  expectedRepo?: string,
  installedSha?: string,
) {
  const managedPin = managedPlugin(db, userId, id)?.artifact
  const pin = managedPin ?? installedSha
  return fetchPluginArtifact(
    db,
    id,
    version,
    managedPin ? undefined : userId,
    pin ?? undefined,
    undefined,
    expectedRepo ? { expectedRepo } : undefined,
  )
}

// Resolves the plugin's optional repo-root CONFIG.md (the agent-facing
// configuration guide): local installs read it from the checkout,
// marketplace installs extract it from the reviewed release tarball.
// Returns null when the plugin ships none.
async function resolveConfigGuide(
  db: Db,
  userId: string,
  source: "marketplace" | "local",
  localPath: string | null,
  pluginId: string,
  version: string,
  archive?: string | null,
  manifest?: PluginManifest,
  artifactPin?: PluginAppliedLog["artifact"],
): Promise<string | null> {
  if (archive === null) return null
  if (source === "local") {
    const ref = !localPath && managedPlugin(db, userId, pluginId)?.snapshot
    if (ref) return frozenPlugin(db, ref, pluginId, version).guide
    return localPath ? readLocalPluginConfigGuide(userId, localPath) : null
  }
  try {
    let path = archive
    let mustMatchManifest = artifactPin?.source === "github_release"
    let guideSha = artifactPin?.configGuideSha256
    if (!path) {
      const fetched = await installedArchive(
        db,
        userId,
        pluginId,
        version,
        manifest?.repo,
        artifactPin?.sha256,
      )
      path = fetched.tarballPath
      if (fetched.source === "github_release") mustMatchManifest = true
      if (guideSha === undefined && fetched.configGuideSha256 !== undefined) {
        guideSha = fetched.configGuideSha256
      }
    }
    const { configGuide } = await extractPluginFilesAsync(path, [], null, null, {
      ...(manifest ? { expectedManifest: manifest } : {}),
      requireManifestMatch: mustMatchManifest && Boolean(manifest),
      includeConfigGuide: true,
      ...(guideSha !== undefined ? { configGuideSha256: guideSha } : {}),
    })
    return configGuide
  } catch (error) {
    // A tarball without CONFIG.md is the normal no-guide case, and an
    // unconfigured marketplace just means no guides on this instance —
    // neither should fail (or even log) the install.
    if (
      error instanceof HttpError &&
      (error.code === "artifact_file" ||
        error.code === "marketplace_unconfigured")
    ) {
      return null
    }
    throw error
  }
}

function inlineToolFiles(manifest: PluginManifest): PluginToolFile[] {
  return (manifest.tools ?? []).map((tool) => ({
    name: tool.name,
    content: tool.content,
    exec: tool.exec !== false,
  }))
}

function assertDesktopPlugin(manifest: PluginManifest) {
  // A marketplace detail may bypass local parsing, even without a version floor.
  if (Object.hasOwn(manifest, "worker"))
    throw new HttpError(400, "Worker installation is disabled", "worker_disabled")
}

export function assertPluginCompatible(manifest: PluginManifest) {
  assertDesktopPlugin(manifest)
  const issue = pluginCompatibilityIssue(manifest.compatibility)
  if (issue) throw new HttpError(400, issue.message, "plugin_api_incompatible")
  if (manifest.configuration !== undefined || manifest.services !== undefined || manifest.dependencies !== undefined || manifest.optionalDependencies !== undefined) {
    const parsed = validatePluginManifest(manifest)
    if (!parsed.ok) throw new HttpError(400, parsed.issues[0]?.message ?? "Invalid plugin manifest", "manifest_invalid")
  }
}

// Creates personas, cron jobs, skills, vault entries, desktop tools, and
// OpenCode extensions declared by the manifest, and records what it created
// so uninstall can reverse every piece.
export async function applyPluginInstall(
  db: Db,
  user: User,
  entry: MarketplaceEntry,
  options: PluginInstallOptions = {},
): Promise<InstalledPlugin & { page: PluginPageStartStatus }> {
  assertPluginCompatible(entry.manifest)
  if (entry.manifest.services?.exports && (options.source !== "local" || options[packSync]))
    throw new HttpError(403, "Service workers require a trusted local installation", "service_local_only")
  const id = entry.manifest.id
  const run = async () => {
    const previous = db.installedPlugin(user.id, id)
    if (previous && isWorkerInstall(previous))
      throw new HttpError(409, "A Worker occupies this plugin ID", "worker_conflict")
    const plan = options[dependencyInstall]
    if (
      options.automaticFrom &&
      (previous?.version !== options.automaticFrom ||
        !automaticUpdateAllowed(db, user.id, id) ||
        entry.manifest.dependencies ||
        entry.manifest.services)
    )
      throw new HttpError(
        409,
        "Automatic update paused by dependency lock",
        "dependency_locked",
      )
    if (!options[packSync] && !plan)
      assertChange(db, user.id, id, {
        manifest: entry.manifest,
        enabled: previous?.enabled ?? true,
      })
    const point =
      !options[packSync] && options.source !== "local"
        ? (plan?.previous ?? checkpoint(db, user.id, entry.manifest))
        : undefined
    if (point) saveDependencies(db, user.id, { point })
    const installed = await installPlugin(db, user, entry, options)
    saveDependencies(db, user.id, {
      approved: plan?.approved,
      ...(plan?.rollback ? { pin: id } : { unpin: id }),
      ...(options[packSync] || options.source === "local"
        ? { removed: id }
        : {}),
    })
    return installed
  }
  return options[packSync] || options[dependencyInstall]
    ? run()
    : personalMutation(db, user.id, id, run)
}

// Run inside the install transaction so a rejected upgrade cannot widen a
// persona's scope or leave a newly created persona behind.
function applyPluginPersonas(
  db: Db,
  userId: string,
  manifest: PluginManifest,
  previous: InstalledPlugin | null,
): string[] {
  if (!manifest.personas?.length) return []

  // Older logs also recorded foreign name matches. A lone historical claim
  // is all we have, but another plugin or a Team Pack takes precedence.
  const owned = new Set(previous?.applied.personaIds)
  if (owned.size) {
    for (const plugin of db.installedPlugins(userId)) {
      if (plugin.pluginId === manifest.id) continue
      for (const id of plugin.applied.personaIds) owned.delete(id)
    }
    for (const id of owned) {
      if (db.getSetting(`pack_owner:${userId}:${id}`)) owned.delete(id)
    }
  }

  const prior = previous?.manifest.personas
  const rows = db.personas(userId)
  const claimed = new Set<string>()
  const ids: string[] = []
  for (const persona of manifest.personas) {
    const name = persona.name.toLowerCase()
    if (claimed.has(name)) continue
    claimed.add(name)
    const matches = rows.filter((row) => row.name.toLowerCase() === name)
    // Omission restores the unrestricted base. An explicit empty MCP list
    // still allows only the user's additions.
    const base = { skills: persona.skills ?? null, mcp: persona.mcp ?? null }
    if (matches.length) {
      const match = matches.find((row) => owned.has(row.id))
      if (!match) continue
      // Instructions are editable. Only replace an unchanged, unambiguous
      // plugin default, using the row as it stands at commit time.
      const defaults = Array.isArray(prior)
        ? prior.filter(
            (p) => typeof p?.name === "string" && p.name.toLowerCase() === name,
          )
        : []
      const unchanged =
        defaults.length === 1 && match.instruction === defaults[0].instruction
      db.updatePersona(match.id, userId, {
        ...base,
        ...(unchanged ? { instruction: persona.instruction } : {}),
      })
      ids.push(match.id)
      continue
    }
    const id = crypto.randomUUID()
    db.createPersona({
      id,
      userId,
      name: persona.name,
      instruction: persona.instruction,
      ...base,
      skillsExtra: null,
      skillsNone: false,
      mcpExtra: null,
      mcpNone: false,
      createdAt: Date.now(),
    })
    ids.push(id)
  }
  return ids
}

async function replacePluginPayload(
  db: Db,
  user: User,
  entry: MarketplaceEntry,
  options: PluginInstallOptions,
) {
  const { manifest } = entry
  const progress = options.progress
  const existing = db.installedPlugin(user.id, manifest.id)
  if (existing) assertDesktopPlugin(existing.manifest as PluginManifest)
  const previous = existing?.applied
  const rendererFiles = new Map<string, string>()
  const source = options.source === "local" ? "local" : "marketplace"
  const localPath = source === "local" ? (options.localPath ?? null) : null
  if (source === "local" && !localPath && !options[packSync]?.snapshot) {
    throw new Error("local install is missing a path")
  }
  // A running page server would keep serving the previous release's code
  // after an upgrade — stop it, then restart below. The was-running sample
  // must come first: the stop deletes the pid/port files the runtime probe
  // reads, so checking after the fact always sees "not running" and the
  // upgrade silently left the tab dead until a manual restart.
  progress?.("stopping_previous_page_server")
  const wasPageRunning = manifest.dashboard?.pages
    ? await pluginPageRuntime(
        user.id,
        manifest.id,
        manifest.dashboard.pages,
      ).catch(() => null)
    : null
  await stopPluginPageServer(user.id, manifest.id, undefined, true).catch(
    () => {},
  )
  const applied: PluginAppliedLog = {
    ...(options.review ? { review: options.review } : {}),
    ...(options.artifactMeta ? { artifact: options.artifactMeta } : {}),
    personaIds: [],
    cronJobIds: [],
    skills: [],
    keys: [],
    tools: [],
    opencode: false,
  }

  try {
    progress?.("resolving_payload")
    // Verify the release artifact BEFORE any state mutation: a failed or
    // tampered payload fetch must leave no personas/cron/skills behind (an
    // upgrade used to keep the rejected content while the row stayed stale).
    let extractedGuide: string | null | undefined = options.guide
    let payloadFiles: PluginToolFile[]
    if (options.files !== undefined) {
      payloadFiles = options.files
    } else {
      const singlePassGuide =
        source === "marketplace" &&
        options.guide === undefined &&
        (Boolean(options.archive) ||
          (manifest.files?.length ?? 0) > 0 ||
          Boolean(manifest.dashboard?.pages?.ui) ||
          Boolean(options.requireManifestMatch))
      const resolved = await resolvePluginFiles(
        db,
        user.id,
        manifest.id,
        entry.version,
        manifest,
        options.archive,
        options.requireManifestMatch,
        options.configGuideSha256,
        options.artifactMeta,
        singlePassGuide,
      )
      payloadFiles = resolved.files
      if (singlePassGuide) extractedGuide = resolved.configGuide ?? null
      if (!applied.artifact && resolved.artifactMeta) {
        applied.artifact = resolved.artifactMeta
      }
    }

    if (manifest.dashboard?.pages?.uiRuntime) {
      if (localPath && !applied.review)
        throw new HttpError(
          409,
          "Review the React checkout before installing",
          "review_missing",
        )
      await checkDesktopRuntime(user.id, options.reactPin)
      applied.reactUi = reactReceipt(
        manifest,
        payloadFiles,
        applied.review?.revision,
        options.reactPin,
      )
      payloadFiles = reactFiles(
        payloadFiles,
        applied.reactUi,
        manifest.dashboard.pages.entry,
      )
    }
    if (manifest.services?.exports) {
      applied.serviceWorkers = freezeWorkers(db, manifest, payloadFiles)
      payloadFiles = []
    }
    const minApi = manifest.compatibility?.minApiVersion
    const declaredSourceByName = new Map(
      (manifest.files ?? []).map((f) => [f.name, f.source]),
    )
    const importsPluginServer = (files: PluginToolFile[]) =>
      files.some((file) => {
        if (file.usesPluginServer === true) return true
        const srcName = declaredSourceByName.get(file.name) ?? file.name
        const isCodeFile =
          file.name === manifest.dashboard?.pages?.entry ||
          /\.(?:[cm]?[jt]sx?)$/i.test(file.name) ||
          /\.(?:[cm]?[jt]sx?)$/i.test(srcName)
        return (
          isCodeFile &&
          /(?:^|[^A-Za-z0-9_])(?:from|import|require)\s*(?:\(\s*)?["']@open-bot\/plugin-server["']/.test(
            file.content,
          )
        )
      })
    if (
      manifest.dashboard?.pages?.entry &&
      ((minApi && compareApiVersion(minApi, "1.1.0") >= 0) ||
        importsPluginServer(payloadFiles))
    ) {
      applied.usesPluginServer = true
    }

    for (const provider of manifest.providers ?? []) {
      if (provider.protocol !== "adapter") continue
      const file = manifest.files?.find(f => f.name === provider.entry)
      const source = payloadFiles.find(f => f.name === provider.entry)?.content
      if (file?.exec !== false || file.vendored || !source?.trim() || Buffer.byteLength(source) > 1024 * 1024)
        throw new HttpError(400, "Expected a non-empty adapter source up to 1 MiB", "invalid_adapter")
      applied.inferenceAdapters ??= {}
      applied.inferenceAdapters[provider.entry] = source
    }

    // Freeze exactly the declared payload at install. Never serve executable
    // renderer bytes from the mutable desktop or a plugin page server.
    let rendererBytes = 0
    for (const renderer of manifest.chat?.renderers ?? []) {
      for (const source of [renderer.entry, ...(renderer.scripts ?? [])]) {
        if (rendererFiles.has(source)) continue
        const file = manifest.files?.find(f => f.source === source && f.exec === false)
        const content = file && payloadFiles.find(f => f.name === file.name)?.content
        if (!content?.trim() || (rendererBytes += Buffer.byteLength(content)) > 8 * 1024 * 1024)
          throw new HttpError(400, "Chat renderer files must be nonempty and total at most 8 MiB", "invalid_chat_renderer")
        rendererFiles.set(source, content)
      }
    }

    if (manifest.dashboard?.tours?.length) {
      const tabs = manifest.dashboard.tabs?.filter(t=>t.kind==='app').map(t=>t.id)
      applied.tours = manifest.dashboard.tours.map(ref=>{
        const name=manifest.files?.find(f=>f.source===ref.source && f.exec===false)?.name
        try {
          const tour=parseTour(JSON.parse(payloadFiles.find(f=>f.name===name)?.content??''),'plugins',manifest.id,tabs)
          if(tour.id!==`plugin.${manifest.id}.${ref.id}`)throw Error('id mismatch')
          return {...tour,trigger:ref.trigger==='install'&&existing||ref.trigger==='update'&&!existing?'manual':ref.trigger}
        } catch(e){throw new HttpError(400,`Tour ${ref.source}: ${String(e)}`,'invalid_tour')}
      })
    }
    // Saved settings survive an upgrade/reinstall: request-provided values
    // win, then everything the user configured keeps its value.
    progress?.("applying_settings_and_personas")
    const savedSettings: Record<string, string> = {}
    const wasSecret = new Set(
      (existing?.manifest as PluginManifest | undefined)?.configs
        ?.filter(configIsSecret)
        .map((c) => c.key),
    )
    const stillSecret = new Set(
      manifest.configs?.filter(configIsSecret).map((c) => c.key),
    )
    for (const setting of db.pluginSettings(user.id, manifest.id)) {
      if (wasSecret.has(setting.key) && !stillSecret.has(setting.key)) continue
      savedSettings[setting.key] = setting.value
    }
    const wantedSettings = pluginSettingsFor(manifest, {
      ...savedSettings,
      ...(options.settings ?? {}),
    })
    for (const [key, value] of Object.entries(wantedSettings)) {
      db.setPluginSetting(user.id, manifest.id, key, value)
    }
    // Settings migration: keys the new manifest no longer declares are dead
    // weight (and keep surfacing in config payloads) — prune them.
    const manifestKeys = new Set(
      (manifest.configs ?? []).map((config) => config.key),
    )
    for (const setting of db.pluginSettings(user.id, manifest.id)) {
      if (!manifestKeys.has(setting.key)) {
        db.deletePluginSetting(user.id, manifest.id, setting.key)
      }
    }

    for (const slug of manifest.permissions?.vaultCreate ?? []) {
      if (!db.getUserKey(user.id, slug)) {
        db.setUserKey(user.id, slug, {
          apiKey: "",
          accountId: "",
          gatewayId: "",
          gatewayToken: "",
          gatewaySlug: "",
          baseUrl: "",
        })
      }
      applied.keys.push(slug)
    }

    const personaSkillWarnings = await personaSkillScopeWarnings(
      db,
      user,
      manifest,
    ).catch(() => [] as string[])

    if (personaSkillWarnings.length > 0) applied.warnings = personaSkillWarnings

    progress?.("applying_cron")
    for (const job of manifest.cron ?? []) {
      const name = `plugin:${manifest.id}:${job.name}`
      const previousOwned = previous?.cronJobIds.find(
        (id) => db.cronJobById(id, user.id)?.name === name,
      )
      // Everything named `plugin:<id>:*` belongs to this plugin (including
      // jobs created outside apply, like the publish guard cron) — replace
      // stale leftovers instead of refusing the install.
      if (previousOwned) {
        db.deleteCronJob(previousOwned, user.id)
      } else {
        const clash = db.cronJobs(user.id).find((row) => row.name === name)
        if (clash) db.deleteCronJob(clash.id, user.id)
      }
      const id = crypto.randomUUID()
      // Manifest validation already enforces the message/script pairing; a
      // missing run means the classic prompt job.
      const runKind =
        job.run === "script" || job.run === "both" || job.run === "auto"
          ? job.run
          : ("prompt" as const)
      const row: CronJob = {
        id,
        userId: user.id,
        name,
        message: job.message ?? "",
        kind: job.cronExpr ? ("cron" as const) : ("every" as const),
        cronExpr: job.cronExpr ?? null,
        everySeconds: job.everySeconds ?? null,
        atMs: null,
        enabled: true,
        deleteAfterRun: false,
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
        script: job.script ?? null,
      }
      row.nextRunAt = nextRunMs(row)
      db.createCronJob(row)
      applied.cronJobIds.push(id)
    }
    // An upgrade that drops a cron entry leaves the previous job behind, and
    // the fresh applied log no longer records it — delete previous-owned jobs
    // the new manifest no longer declares. Jobs created outside apply (the
    // publish guard cron) survive; uninstall sweeps those.
    for (const id of previous?.cronJobIds ?? []) {
      if (!applied.cronJobIds.includes(id) && db.cronJobById(id, user.id)) {
        db.deleteCronJob(id, user.id)
      }
    }

    if ((manifest.skills?.length ?? 0) > 0) {
      progress?.("reading_skills")
      const owned = new Set(previous?.skills ?? [])
      // A same-named skill nobody else declares is ours to replace: an
      // install aborted before the row landed, a workaround that installed
      // the skill by hand, or a description rewrite between versions would
      // all hard-fail forever otherwise (remove cannot reclaim a skill the
      // install record never owned).
      const otherDeclared = new Set<string>()
      for (const other of db.installedPlugins(user.id)) {
        if (other.pluginId === manifest.id) continue
        const otherManifest = other.manifest as PluginManifest
        for (const otherSkill of otherManifest.skills ?? [])
          otherDeclared.add(otherSkill.name)
      }
      // Upstream OpenViking failures (auth, quota, downtime) must not abort
      // the install and leave the desktop running the old payload (#271):
      // record a loud warning and continue with the tools, config, and MCP
      // surfaces. Ownership continuity survives for skills a previous
      // version already owned, so uninstall still reclaims the stale body.
      const skillSyncIssues: string[] = []
      const skillError = (error: unknown) =>
        error instanceof Error ? error.message : String(error)
      const skills = await vikingSkills(user, db).catch((error) => {
        skillSyncIssues.push(
          `OpenViking is unreachable — plugin skills were not synced: ${skillError(error)}`,
        )
        return null
      })
      let catalogReadable = skills !== null
      const existing = new Map<string, string>()
      if (skills) {
        try {
          for (const row of await withVikingRetries(() => skills.list()))
            existing.set(row.name, row.description)
        } catch (error) {
          catalogReadable = false
          skillSyncIssues.push(
            `OpenViking skill catalog was unreadable — ownership checks were skipped: ${skillError(error)}`,
          )
        }
      }
      for (const skill of manifest.skills ?? []) {
        progress?.(`writing_skill:${skill.name}`)
        if (!skills) continue
        if (!catalogReadable && otherDeclared.has(skill.name)) {
          skillSyncIssues.push(
            `plugin skill ${skill.name} was skipped — the catalog was unreadable and another installed plugin declares that name`,
          )
          continue
        }
        const existingDescription = existing.get(skill.name)
        // Adopt a skill this plugin left behind (an install aborted before
        // the row landed writes the skill but records nothing): the manifest
        // declares the exact description, so a match means the orphan is
        // ours to replace.
        const ours =
          owned.has(skill.name) ||
          existingDescription === skill.description ||
          !otherDeclared.has(skill.name)
        if (existingDescription !== undefined && !ours) {
          const owner = db
            .installedPlugins(user.id)
            .find((other) =>
              ((other.manifest as PluginManifest).skills ?? []).some(
                (otherSkill) => otherSkill.name === skill.name,
              ),
            )
          throw new Error(
            `a skill named ${skill.name} is already owned by the installed plugin ${owner?.pluginId ?? "another plugin"} — uninstall that plugin first, or rename the skill in this manifest, then retry`,
          )
        }
        try {
          await withVikingRetries(() =>
            skills.save({
              name: skill.name,
              description: skill.description,
              body: skill.body,
            }),
          )
        } catch (error) {
          // Name the failing step: a bare OpenViking timeout here left
          // installs undiagnosable — which skill, which phase (#28/#113).
          skillSyncIssues.push(
            `plugin skill ${skill.name} could not be synced to OpenViking: ${skillError(error)} — the install continues; re-run the install to retry the skill`,
          )
          if (owned.has(skill.name) && !applied.skills.includes(skill.name))
            applied.skills.push(skill.name)
          continue
        }
        // Mirror for the opencode skill loader (#15/#19); best-effort.
        await writeVikingSkillFile(
          user.id,
          skill.name,
          skillFileContent(skill),
        ).catch(() => {})
        if (!applied.skills.includes(skill.name))
          applied.skills.push(skill.name)
      }
      if (skillSyncIssues.length > 0)
        applied.warnings = [...(applied.warnings ?? []), ...skillSyncIssues]
    }

    progress?.("syncing_tools")
    const toolFiles: PluginToolFile[] = [
      ...inlineToolFiles(manifest),
      ...payloadFiles,
    ]
    if (manifest.configuration) {
      const config = toolFiles.find(f => f.name === "config" && f.exec)
      applied.configuration = {
        reviewed: source==="local" ? !!options.review && !options.review.ownerSelected : options.configurationReviewed===true,
        ...(config ? { toolDigest: configurationHash("sha256").update(config.content).digest("hex") } : {})
      }
    }
    // Prune runs even when the new manifest declares no files: a renamed or
    // dropped files[] entry must not leave the old binary behind.
    await prunePluginTools(user.id, manifest.id, [
      ...toolFiles.map((file) => file.name),
      ...(previous?.reactUi
        ? [reactName(previous.reactUi), reactServerName(previous.reactUi)]
        : []),
    ])
    if (toolFiles.length > 0) {
      const synced = await syncPluginTools(user.id, manifest.id, toolFiles)
      // A marketplace install can legitimately run while the desktop sleeps
      // (the boot resync copies the tools then). A local --path install just
      // read these files FROM the running desktop, so a skipped sync here
      // means the copy never landed — fail loudly instead of recording
      // tools as applied over a stale binary.
      if (synced === false && (source === "local" || options[packSync])) {
        throw new Error(
          "the desktop stopped before the plugin files could be copied — start it and re-run the install",
        )
      }
      for (const file of toolFiles) applied.tools.push(file.name)
    }

    progress?.("syncing_config")
    const payload = pluginConfigPayload(db, user.id, manifest, wantedSettings,options[packSync])
    await syncPluginAuth(user.id, manifest.id, payload)

    // The CONFIG.md guide is a best-effort surface: a missing guide is normal,
    // and extraction/sync failures never fail the install (the boot re-sync
    // retries when the marker is set).
    progress?.("syncing_config_guide")
    try {
      const guide =
        extractedGuide !== undefined
          ? extractedGuide
          : await resolveConfigGuide(
              db,
              user.id,
              source,
              options.localSnapshot ?? options.review?.snapshot ?? localPath,
              manifest.id,
              entry.version,
              options.archive,
              manifest,
              applied.artifact,
            )
      if (guide) {
        await syncPluginConfigGuide(user.id, manifest.id, guide).catch(
          (error) => {
            console.error(
              `plugin ${manifest.id} config guide write failed: ${
                error instanceof Error ? error.message : error
              }`,
            )
          },
        )
        applied.configGuide = true
      }
    } catch (error) {
      console.error(
        `plugin ${manifest.id} config guide extraction failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    }

    const setupCommands = manifest.setup?.commands ?? []
    if (setupCommands.length > 0) {
      progress?.("running_setup_commands")
      const result = await runPluginInitCommands(
        user.id,
        manifest.id,
        setupCommands,
      )
      applied.init = initLogEntry(result)
      if (!result.ok) {
        console.error(
          `plugin ${manifest.id} setup commands failed${
            result.timedOut ? " (timed out)" : ""
          }: ${result.output.slice(0, 500)}`,
        )
      }
    }

    progress?.("syncing_opencode")
    const opencode = manifest.opencode
    if (opencode?.agentsMd) {
      await syncPluginAgentsMd(user.id, manifest.id, opencode.agentsMd)
      applied.agentsMd = true
    }
    let mcpStatus: Record<string, string> = {}
    if (
      opencode &&
      (opencode.plugin?.length ||
        opencode.mcp ||
        opencode.agents ||
        opencode.agentTools)
    ) {
      // Same entry rules the dashboard's MCP tab enforces — a bad manifest
      // shape fails the install with a clear error instead of merging a dead
      // entry into opencode.json.
      const mcpServers = withDefaultMcpPath(validateMcpMap(opencode.mcp))
      // Recorded before the merge so even a failed fresh install's revert
      // sweeps every name this version could have written into opencode.json.
      applied.mcpNames = [
        ...new Set([...(applied.mcpNames ?? []), ...Object.keys(mcpServers)]),
      ]
      await syncOpencodePlugin(user.id, {
        addPlugins: opencode.plugin ?? [],
        removePlugins: [],
        addMcp: mcpServers,
        removeMcp: [],
        addAgents: opencode.agents ?? {},
        removeAgents: [],
        addAgentTools: opencode.agentTools ?? {},
        removeAgentTools: {},
      })
      applied.opencode = true
      // Hot-connect the new servers into the running daemon: tools go live in
      // new threads immediately, without waiting for a restart the installing
      // agent's own busy turn would keep deferred. Force is required: an
      // install or update ships new server code, so an already-connected
      // process from the previous version would keep running stale code.
      progress?.("connecting_mcp")
      mcpStatus = await connectMcpServers(db, user.id, mcpServers, {
        force: true,
      })
      if (Object.keys(mcpStatus).length > 0) applied.mcp = mcpStatus
    }
    if (applied.agentsMd || applied.opencode) {
      if (applied.agentsMd) {
        await syncOpencodePlugin(user.id, {
          addPlugins: [],
          removePlugins: [],
          addMcp: {},
          removeMcp: [],
          addInstructions: [pluginAgentsMdPath(manifest.id)],
          removeInstructions: [],
        })
      }
      // An MCP-only patch that fully live-connected skips the restart — the
      // daemon already runs the new servers, and the deferred kill would only
      // risk aborting the installing agent's turn for nothing.
      const restartNeeded =
        applied.agentsMd ||
        (opencode?.plugin?.length ?? 0) > 0 ||
        Object.keys(opencode?.agents ?? {}).length > 0 ||
        Object.keys(opencode?.agentTools ?? {}).length > 0 ||
        // A disabled entry is intentionally off — like "connected", it needs
        // no daemon restart.
        Object.values(mcpStatus).some(
          (status) => status !== "connected" && !status.startsWith("disabled"),
        )
      if (restartNeeded) {
        progress?.("scheduling_opencode_restart")
        await restartOpencode(user.id, { db }).catch(() => {})
      }
    }
  } catch (error) {
    // Keep the failed phase visible while cleanup may itself be slow.
    // The receipt's terminal state is recorded only after cleanup returns.
    // A failed fresh install must leave nothing behind. A failed upgrade can
    // leave a partially upgraded state; uninstall still cleans everything.
    if (!existing) {
      try {
        await revertApplied(db, user, manifest.id, applied)
      } catch {
        // best effort
      }
    }
    throw error
  }

  progress?.("recording_install")
  const now = Date.now()
  db.atomic(() => {
    applied.personaIds = applyPluginPersonas(db, user.id, manifest, existing)
    if (existing) {
      db.updateInstalledPlugin(user.id, manifest.id, {
        version: entry.version,
        manifest: JSON.stringify(manifest),
        readme: entry.readme ?? existing.readme,
        source,
        localPath,
      })
    } else {
      db.createInstalledPlugin({
        id: crypto.randomUUID(),
        userId: user.id,
        pluginId: manifest.id,
        version: entry.version,
        manifest: JSON.stringify(manifest),
        readme: entry.readme,
        enabled: true,
        source,
        localPath,
        applied: "{}",
        createdAt: now,
        updatedAt: now,
      })
    }
    revokePluginServices(db, user.id, manifest.id)
    db.setInstalledPluginApplied(user.id, manifest.id, applied)
    if (rendererFiles.size) {
      // The upsert can preserve the id of a concurrent install.
      const saved = db.installedPlugin(user.id, manifest.id)
      if (!saved) throw new Error("Missing renderer install")
      db.saveChatRendererFiles(saved.id, rendererFiles)
    }
  })
  if (manifest.providers || existing?.manifest.providers)
    await syncInference(db, user.id, existing ?? undefined).catch(() => console.warn("Plugin provider sync deferred"))
  if (options[packSync]) saveManagedPlugin(db, user.id, manifest.id, options[packSync])
  reconcilePluginNames(db, user.id)
  if (previous?.review && previous.review.snapshot !== options.review?.snapshot)
    await discardSnapshot(user.id, previous.review.snapshot)
  return { wasPageRunning, existing }
}

async function installPlugin(db: Db, user: User, entry: MarketplaceEntry, options: PluginInstallOptions): Promise<InstalledPlugin & { page: PluginPageStartStatus }> {
  const { manifest } = entry
  const progress = options.progress
  const { wasPageRunning, existing } = await withPluginPageUpdate(
    user.id, manifest.id, () => replacePluginPayload(db, user, entry, options),
  )
  // Lazy lifecycle: installs never boot the page server — the first
  // dashboard/webhook request does. Only a server that was already running
  // (sampled before the stop above) restarts here so an upgrade picks up its
  // new code; the outcome still rides on the response (port + health) so
  // upgrade output stays diagnosable. An always-on server is started like
  // any other desktop start: keeping it up is what it is for.
  let page: PluginPageStartStatus = {
    attempted: false,
    running: false,
    port: null,
  }
  if (
    manifest.dashboard?.pages &&
    (wasPageRunning?.running ||
      pageLifecycle(manifest.dashboard.pages).alwaysOn)
  ) {
    progress?.("restarting_page_server")
    const row = db.installedPlugin(user.id, manifest.id)
    if (row?.enabled) {
      page = { attempted: true, running: false, port: null }
      try {
        page.port = await restartPluginPageServer(user.id, row, undefined, {
          waitMs: PAGE_INSTALL_WAIT_MAX_MS,
        })
        page.running = true
      } catch (error) {
        if (error instanceof RetryableError) page.pending = true
        page.error =
          error instanceof RetryableError
            ? `page server is still starting — ob-plugin page ${manifest.id} says when it is up`
            : error instanceof Error
              ? error.message
              : String(error)
      }
    }
  }
  const row = db.installedPlugin(user.id, manifest.id)
  if (!row) throw new Error("plugin row disappeared after install")
  if (!existing) void dispatchPluginLifecycle(db, user.id, "plugin.enable", manifest.id)
  return { ...row, page }
}

export type PluginRevertResult = {
  leftoverSkills: string[]
}

async function revertApplied(
  db: Db,
  user: User,
  pluginId: string,
  applied: InstalledPlugin["applied"],
): Promise<PluginRevertResult> {
  for (const id of applied.personaIds) {
    const persona = db.personaById(id, user.id)
    if (persona) db.deletePersona(id, user.id)
  }
  for (const id of applied.cronJobIds) db.deleteCronJob(id, user.id)
  // Best-effort becomes verified: retry transient viking failures and report
  // anything that survived so the uninstall result can name the leftovers.
  const leftoverSkills: string[] = []
  if (applied.skills.length > 0) {
    const skills = await vikingSkills(user, db).catch(() => null)
    if (!skills) {
      leftoverSkills.push(...applied.skills)
    } else {
      for (const name of applied.skills) {
        try {
          await withVikingRetries(() => skills.remove(name))
          await writeVikingSkillFile(user.id, name, null).catch(() => {})
        } catch {
          leftoverSkills.push(name)
        }
      }
    }
  }
  for (const slug of applied.keys) {
    const key = db.getUserKey(user.id, slug)
    if (key && key.apiKey === "") db.clearUserKey(user.id, slug)
  }
  if (applied.tools.length > 0) {
    await removePluginTools(user.id, pluginId, applied.tools).catch(() => {})
  }
  // Sweep the whole prefix too: renamed files[] entries from earlier versions
  // are not in applied.tools and would otherwise leak.
  await removeAllPluginTools(user.id, pluginId).catch(() => {})
  if (applied.opencode) {
    const manifest = db.installedPlugin(user.id, pluginId)?.manifest as
      | PluginManifest
      | undefined
    // Union the current manifest with every name this install ever merged:
    // a server dropped from a later manifest version would otherwise leak
    // in opencode.json forever.
    const mcpNames = [
      ...new Set([
        ...(applied.mcpNames ?? []),
        ...Object.keys((manifest?.opencode?.mcp ?? {}) as object),
      ]),
    ]
    await syncOpencodePlugin(user.id, {
      addPlugins: [],
      removePlugins: manifest?.opencode?.plugin ?? [],
      addMcp: {},
      removeMcp: mcpNames,
      addAgents: {},
      removeAgents: Object.keys(manifest?.opencode?.agents ?? {}),
      addAgentTools: {},
      removeAgentTools: manifest?.opencode?.agentTools ?? {},
    }).catch(() => {})
    // A running daemon keeps removed MCP servers until its next restart —
    // drop them live so uninstall stops the tools immediately.
    await disconnectMcpServers(db, user.id, mcpNames).catch(() => {})
  }
  if (applied.agentsMd) {
    await syncOpencodePlugin(user.id, {
      addPlugins: [],
      removePlugins: [],
      addMcp: {},
      removeMcp: [],
      addInstructions: [],
      removeInstructions: [pluginAgentsMdPath(pluginId)],
    }).catch(() => {})
    await syncPluginAgentsMd(user.id, pluginId, null).catch(() => {})
  }
  if (applied.configGuide) {
    await syncPluginConfigGuide(user.id, pluginId, null).catch(() => {})
  }
  return { leftoverSkills }
}

export async function applyPluginUninstall(
  db: Db,
  user: User,
  row: InstalledPlugin,
): Promise<PluginRevertResult> {
  return personalMutation(
    db,
    user.id,
    row.pluginId,
    async () => {
      const current = db.installedPlugin(user.id, row.pluginId)
      if (
        !current ||
        current.id !== row.id ||
        current.frameRevision !== row.frameRevision
      )
        throw new HttpError(
          409,
          "Plugin changed before removal",
          "plugin_changed",
        )
      if (!managedPlugin(db, user.id, row.pluginId))
        assertChange(db, user.id, row.pluginId)
      const result = await uninstallPlugin(db, user, current)
      saveDependencies(db, user.id, { removed: row.pluginId })
      return result
    },
    true,
  )
}

async function uninstallPlugin(db: Db, user: User, row: InstalledPlugin): Promise<PluginRevertResult> {
  assertDesktopPlugin(row.manifest as PluginManifest)
  const current = db.installedPlugin(user.id, row.pluginId)
  if (current) assertDesktopPlugin(current.manifest as PluginManifest)
  // Best-effort environment cleanup before the managed artifacts disappear.
  await stopPluginPageServer(user.id, row.pluginId).catch(() => {})
  await removePluginPageLog(user.id, row.pluginId).catch(() => {})
  const cleanup = (row.manifest as PluginManifest).setup?.uninstall ?? []
  if (cleanup.length > 0) {
    await runPluginInitCommands(
      user.id,
      row.pluginId,
      cleanup,
      "uninstall",
    ).catch(() => {})
  }
  const { leftoverSkills } = await revertApplied(
    db,
    user,
    row.pluginId,
    row.applied,
  )
  // Jobs created outside apply (the publish guard cron, plugin tooling) are
  // owned by the `plugin:<id>:` name prefix — sweep them so remove→reinstall
  // never hits a "scheduled job already exists" clash.
  const guardSessionIds: string[] = []
  for (const job of db.cronJobs(user.id)) {
    if (!job.name.startsWith(`plugin:${row.pluginId}:`)) continue
    if (GUARD_JOB_RE.test(job.name)) {
      guardSessionIds.push(job.sessionId ?? "")
      await cleanupGuardJobReviews(db, user.id, job.id).catch(() => {})
    }
    db.deleteCronJob(job.id, user.id)
  }
  if (guardSessionIds.length > 0) {
    // The uninstalled plugin may have been the last one guarded: the shared
    // thread (and its screen) goes with it. Best effort, desktop-up only.
    void cleanupGuardSharedThread(db, user.id, guardSessionIds).catch(() => {})
  }
  await syncPluginAuth(user.id, row.pluginId, null).catch(() => {})
  // Sweep the guide even when the applied log lost its marker (upgrades from
  // versions before CONFIG.md, partially failed installs).
  await syncPluginConfigGuide(user.id, row.pluginId, null).catch(() => {})
  // The plugin's database goes with it: what it stored was its own.
  deletePluginDatabase(user.id, row.pluginId)
  revokePluginServices(db, user.id, row.pluginId)
  db.deleteInstalledPlugin(user.id, row.pluginId)
  // An install a removed pack left behind goes with its record: nothing may
  // remember the plugin as the pack's once its row is gone, or the personal
  // copy installed next would be refused as managed.
  saveManagedPlugin(db, user.id, row.pluginId, null)
  if (row.manifest.providers)
    await syncInference(db, user.id, row).catch(() => console.warn("Plugin provider sync deferred"))
  reconcilePluginNames(db, user.id)
  await discardSnapshot(user.id, row.applied.review?.snapshot)
  return { leftoverSkills }
}

// Re-runs the manifest's root setup commands (visible + retryable path for a
// failed install/boot setup). Updates the applied init log either way.
export async function retryPluginSetup(
  db: Db,
  user: User,
  row: InstalledPlugin,
): Promise<PluginAppliedLog["init"]> {
  const manifest = row.manifest as PluginManifest
  assertDesktopPlugin(manifest)
  const commands = manifest.setup?.commands ?? []
  if (commands.length === 0) {
    throw new Error("this plugin declares no setup commands")
  }
  const waking = (await desktopPhase(user.id)) !== "running"
  if (waking && !(await wakeDesktop(db, user.id)))
    throw new Error("desktop record missing")
  if (waking || pluginSetupInFlight(user.id)) {
    await pluginSetupDone(user.id)
    const current = db.installedPlugin(user.id, row.pluginId)
    if (current?.id !== row.id || current.enabled !== row.enabled ||
        JSON.stringify(current.manifest) !== JSON.stringify(row.manifest))
      throw new Error("plugin changed during startup; retry setup")
    // Enabled plugins already run on boot. Never replay root commands on
    // failure or use a stale success when the boot hook left no receipt.
    if (row.enabled) {
      const init = current.applied.init
      if (!init || init.ranAt === row.applied.init?.ranAt)
        throw new Error("boot setup unconfirmed; retry setup")
      if (!init.ok) throw new Error(`setup failed: ${init.output.slice(-500)}`)
      return init
    }
    row = current
  }
  const result = await runPluginInitCommands(
    user.id,
    row.pluginId,
    commands,
    "retry",
  )
  const init = initLogEntry(result) ?? row.applied.init
  if (init) {
    db.setInstalledPluginApplied(user.id, row.pluginId, {
      ...row.applied,
      init,
    })
  }
  if (!result.ok) {
    throw new Error(
      `setup failed${result.timedOut ? " (timed out)" : ""}: ${result.output.slice(-500)}`,
    )
  }
  return init
}

// Deep enable/disable. Beyond the OpenCode surfaces, a disabled plugin also
// pauses its cron jobs, unloads its skills from OpenViking, and drops its
// config file (which holds vault secrets). Enable restores all of it from the
// manifest snapshot stored on the installed row.
export async function setPluginEnabled(
  db: Db,
  user: User,
  row: InstalledPlugin,
  enable: boolean,
  authority?: typeof packSync | typeof dependencyInstall,
): Promise<InstalledPlugin> {
  assertDesktopPlugin(row.manifest as PluginManifest)
  const run = async () => {
    const current = db.installedPlugin(user.id, row.pluginId)
    if (
      !current ||
      current.id !== row.id ||
      current.frameRevision !== row.frameRevision
    )
      throw new HttpError(409, "Plugin changed before toggle", "plugin_changed")
    assertDesktopPlugin(current.manifest as PluginManifest)
    if (authority !== packSync)
      assertChange(db, user.id, row.pluginId, {
        manifest: current.manifest as PluginManifest,
        enabled: enable,
      })
    const result = await togglePlugin(db, user, current, enable)
    saveDependencies(db, user.id)
    return result
  }
  return authority === packSync || authority === dependencyInstall
    ? run()
    : personalMutation(db, user.id, row.pluginId, run)
}

async function togglePlugin(db: Db, user: User, row: InstalledPlugin, enable: boolean): Promise<InstalledPlugin> {
  const current = db.installedPlugin(user.id, row.pluginId)
  if (current) assertDesktopPlugin(current.manifest as PluginManifest)
  const manifest = row.manifest as PluginManifest
  const pluginId = row.pluginId

  // OpenCode surfaces go first: they are the only steps here that can throw
  // (syncOpencodePlugin, connectMcpServers, agentsMd sync). Every step after
  // them is caught or a pure DB write, so a desktop-side failure leaves the
  // enabled flag, cron jobs, skills, and config untouched — a retry of the
  // same action heals, and the install never ends up half-disabled. The old
  // order flipped the flag first, so one failing jq patch left the DB saying
  // disabled while the desktop still ran the plugin's MCP/agents.
  const oc = manifest.opencode
  if (
    oc &&
    (oc.plugin?.length || oc.mcp || oc.agents || oc.agentTools || oc.agentsMd)
  ) {
    if (oc.agentsMd) {
      const instructions = pluginAgentsMdPath(pluginId)
      if (enable) {
        await syncPluginAgentsMd(user.id, pluginId, oc.agentsMd)
      }
      await syncOpencodePlugin(
        user.id,
        enable
          ? {
              addPlugins: [],
              removePlugins: [],
              addMcp: {},
              removeMcp: [],
              addInstructions: [instructions],
              removeInstructions: [],
            }
          : {
              addPlugins: [],
              removePlugins: [],
              addMcp: {},
              removeMcp: [],
              addInstructions: [],
              removeInstructions: [instructions],
            },
      )
    }
    let mcpStatus: Record<string, string> = {}
    if (oc.plugin?.length || oc.mcp || oc.agents || oc.agentTools) {
      if (enable) {
        // Same defaults as the install path: agent PATH for local servers,
        // forced reconnect so enable always runs the installed code.
        const mcpServers = withDefaultMcpPath(validateMcpMap(oc.mcp))
        // Older installs predate applied.mcpNames; re-record on enable so
        // their uninstall sweep covers the names too. row.applied is kept in
        // sync because the mcp-status write below spreads it.
        row.applied = {
          ...row.applied,
          mcpNames: [
            ...new Set([
              ...(row.applied.mcpNames ?? []),
              ...Object.keys(mcpServers),
            ]),
          ],
        }
        db.setInstalledPluginApplied(user.id, pluginId, row.applied)
        await syncOpencodePlugin(user.id, {
          addPlugins: oc.plugin ?? [],
          removePlugins: [],
          addMcp: mcpServers,
          removeMcp: [],
          addAgents: oc.agents ?? {},
          removeAgents: [],
          addAgentTools: oc.agentTools ?? {},
          removeAgentTools: {},
        })
        mcpStatus = await connectMcpServers(db, user.id, mcpServers, {
          force: true,
        })
      } else {
        const mcpNames = Object.keys((oc.mcp ?? {}) as object)
        await syncOpencodePlugin(user.id, {
          addPlugins: [],
          removePlugins: oc.plugin ?? [],
          addMcp: {},
          removeMcp: mcpNames,
          addAgents: {},
          removeAgents: Object.keys(oc.agents ?? {}),
          addAgentTools: {},
          removeAgentTools: oc.agentTools ?? {},
        })
        // A running daemon keeps removed servers until its next restart —
        // drop them live so disable stops the tools immediately.
        await disconnectMcpServers(db, user.id, mcpNames).catch(() => {})
      }
    }
    if (Object.keys(mcpStatus).length > 0) {
      db.setInstalledPluginApplied(user.id, pluginId, {
        ...row.applied,
        mcp: mcpStatus,
      })
    }
    // Skip the restart only for a pure enable whose MCP entries all went live
    // through the runtime connect above (or are manifest-disabled, which is
    // off by design and loads at the next boot); everything else needs one.
    const mcpFullyLive =
      enable &&
      Object.keys(mcpStatus).length > 0 &&
      Object.values(mcpStatus).every(
        (status) => status === "connected" || status.startsWith("disabled"),
      )
    const otherSurfaces =
      (oc.plugin?.length ?? 0) > 0 ||
      Object.keys(oc.agents ?? {}).length > 0 ||
      Object.keys(oc.agentTools ?? {}).length > 0
    if (oc.agentsMd || otherSurfaces || !mcpFullyLive) {
      await restartOpencode(user.id, { db }).catch(() => {})
    }
  }

  const wasEnabled = db.installedPlugin(user.id, pluginId)?.enabled
  if (wasEnabled && !enable)
    await dispatchPluginLifecycle(db, user.id, "plugin.disable", pluginId)
  const updated = db.setInstalledPluginEnabled(user.id, row.pluginId, enable)
  if (!enable) revokePluginServices(db, user.id, row.pluginId)
  if (row.manifest.providers)
    await syncInference(db, user.id).catch(() => console.warn("Plugin provider sync deferred"))
  reconcilePluginNames(db, user.id)

  for (const jobId of row.applied.cronJobIds) {
    const job = db.cronJobById(jobId, user.id)
    if (!job) continue
    if (enable && !job.enabled) {
      db.updateCronJob(jobId, user.id, {
        enabled: true,
        nextRunAt: nextRunMs(job),
      })
    } else if (!enable && job.enabled) {
      db.updateCronJob(jobId, user.id, { enabled: false })
    }
  }

  if ((manifest.skills?.length ?? 0) > 0) {
    try {
      const skills = await vikingSkills(user, db)
      if (enable) {
        const owned = new Set(row.applied.skills)
        const existingNames = new Set(
          (await skills.list().catch(() => [])).map((s) => s.name),
        )
        for (const skill of manifest.skills ?? []) {
          // Only skills this install created come back. If the name is taken
          // at enable time it is either our own (disable failed to remove it
          // — already correct) or a foreign skill (never clobber it).
          if (!owned.has(skill.name) || existingNames.has(skill.name)) continue
          await skills
            .save({
              name: skill.name,
              description: skill.description,
              body: skill.body,
            })
            .catch(() => {})
          await writeVikingSkillFile(
            user.id,
            skill.name,
            skillFileContent(skill),
          ).catch(() => {})
        }
      } else {
        for (const name of row.applied.skills) {
          await skills.remove(name).catch(() => {})
          await writeVikingSkillFile(user.id, name, null).catch(() => {})
        }
      }
    } catch (error) {
      console.error(
        `plugin ${pluginId} skill ${enable ? "reload" : "unload"} failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    }
  }

  // The config file carries vault secrets; a disabled plugin loses it and
  // gets a fresh copy (from current settings + vault values) on enable.
  if (enable) {
    await reapplyPluginConfig(db, user, row).catch((error) => {
      console.error(
        `plugin ${pluginId} config restore failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    })
    if (row.applied.configGuide) {
      try {
        const guide = await resolveConfigGuide(
          db,
          user.id,
          row.source,
          row.applied.review?.snapshot ?? row.localPath,
          pluginId,
          row.version,
          undefined,
          row.manifest as PluginManifest,
          row.applied.artifact,
        )
        if (guide) await syncPluginConfigGuide(user.id, pluginId, guide)
      } catch (error) {
        console.error(
          `plugin ${pluginId} config guide restore failed: ${
            error instanceof Error ? error.message : error
          }`,
        )
      }
    }
    // Lazy lifecycle: enabling never boots the page server — the first
    // dashboard/webhook request does (the proxy ensures on demand). An
    // always-on server comes up now, on the config just restored.
    if (pageLifecycle(manifest.dashboard?.pages).alwaysOn) {
      try {
        await launchPluginPageServer(
          user.id,
          db.installedPlugin(user.id, pluginId) ?? updated ?? row,
        )
      } catch (error) {
        console.error(
          `plugin ${pluginId} always-on page start deferred: ${
            error instanceof Error ? error.message : error
          }`,
        )
      }
    }
  } else {
    await stopPluginPageServer(user.id, pluginId).catch(() => {})
    await syncPluginAuth(user.id, pluginId, null).catch((error) => {
      console.error(
        `plugin ${pluginId} config removal failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    })
    await syncPluginConfigGuide(user.id, pluginId, null).catch((error) => {
      console.error(
        `plugin ${pluginId} config guide removal failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    })
  }

  if (wasEnabled === false && enable)
    void dispatchPluginLifecycle(db, user.id, "plugin.enable", pluginId)
  return db.installedPlugin(user.id, pluginId) ?? updated ?? row
}

export async function reapplyPluginConfig(
  db: Db,
  user: User,
  row: InstalledPlugin,
) {
  const manifest = row.manifest as PluginManifest
  if (Object.hasOwn(manifest, "worker")) return
  const saved: Record<string, string> = {}
  for (const setting of db.pluginSettings(user.id, row.pluginId)) {
    saved[setting.key] = setting.value
  }
  const settings = pluginSettingsFor(manifest, saved)
  try {
    const wrote = await syncPluginAuth(
      user.id,
      row.pluginId,
      pluginConfigPayload(db, user.id, manifest, settings),
    )
    // false = the desktop is not running: the write never happened, so the
    // pending queue must keep the plugin for the next desktop-up flush. A
    // silent skip here is how a freshly saved shared vault key got rolled
    // back to its stale on-disk copy.
    if (!wrote) {
      throw new Error("desktop is not running — config sync deferred")
    }
    pendingConfigSyncs.delete(configSyncKey(user.id, row.pluginId))
  } catch (error) {
    markPendingConfigSync(user.id, row.pluginId)
    throw error
  }
}

// Config syncs that could not reach the desktop (asleep mid-save, transient
// docker-exec failure), flushed when the desktop next comes up so a shared
// vault key saved while the desktop slept is never left stale on disk.
const pendingConfigSyncs = new Map<string, number>()

function configSyncKey(userId: string, pluginId: string) {
  return `${userId}\0${pluginId}`
}

function markPendingConfigSync(userId: string, pluginId: string) {
  pendingConfigSyncs.set(configSyncKey(userId, pluginId), Date.now())
}

export function pendingPluginConfigSyncCount() {
  return pendingConfigSyncs.size
}

export function clearPendingPluginConfigSyncs() {
  pendingConfigSyncs.clear()
}

export async function flushPendingPluginConfigs(db: Db, userId: string) {
  const user = db.userById(userId)
  if (!user) {
    for (const key of [...pendingConfigSyncs.keys()]) {
      if (key.startsWith(`${userId}\0`)) pendingConfigSyncs.delete(key)
    }
    return
  }
  for (const key of [...pendingConfigSyncs.keys()]) {
    if (!key.startsWith(`${userId}\0`)) continue
    const pluginId = key.slice(userId.length + 1)
    pendingConfigSyncs.delete(key)
    const row = db.installedPlugin(userId, pluginId)
    if (!row || !row.enabled) continue
    try {
      await reapplyPluginConfig(db, user, row)
    } catch (error) {
      markPendingConfigSync(userId, pluginId)
      console.error(
        `plugin ${pluginId} deferred config sync failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    }
  }
}

export function pluginsForVaultSlug(
  rows: InstalledPlugin[],
  slug: string,
): InstalledPlugin[] {
  return rows.filter((row) => {
    if (!row.enabled) return false
    const manifest = row.manifest as PluginManifest
    // Both access levels: the config payload ships vault.<slug> for
    // vaultCreate-only plugins too, so a vault write must re-sync them.
    return (
      (manifest.permissions?.vaultRead ?? []).includes(slug) ||
      (manifest.permissions?.vaultCreate ?? []).includes(slug)
    )
  })
}

// Plugin-declared vault keys that are not shared provider slugs, merged into
// the Keys tab so every key on the account is managed in one place. Slugs a
// shared provider already owns (keyVaultSpecById) stay on the static catalog;
// duplicate declarations across plugins collapse into one entry.
export type PluginVaultKey = {
  slug: string
  pluginIds: string[]
  pluginNames: string[]
  access: "create" | "read"
  enabled: boolean
}

export function pluginVaultKeys(rows: InstalledPlugin[]): PluginVaultKey[] {
  const merged = new Map<
    string,
    PluginVaultKey & { creatable: Set<string>; enabledCount: number }
  >()
  for (const row of rows) {
    const manifest = row.manifest as PluginManifest
    const creatable = new Set(manifest.permissions?.vaultCreate ?? [])
    const slugs = new Set([
      ...creatable,
      ...(manifest.permissions?.vaultRead ?? []),
    ])
    for (const slug of slugs) {
      if (keyVaultSpecById(slug)) continue
      let entry = merged.get(slug)
      if (!entry) {
        entry = {
          slug,
          pluginIds: [],
          pluginNames: [],
          access: "read",
          enabled: false,
          creatable: new Set(),
          enabledCount: 0,
        }
        merged.set(slug, entry)
      }
      if (!entry.pluginIds.includes(row.pluginId)) {
        entry.pluginIds.push(row.pluginId)
        entry.pluginNames.push(manifest.name || row.pluginId)
      }
      if (creatable.has(slug)) entry.creatable.add(row.pluginId)
      if (row.enabled) entry.enabledCount += 1
    }
  }
  return [...merged.values()].map(({ creatable, enabledCount, ...rest }) => ({
    ...rest,
    access: creatable.size > 0 ? ("create" as const) : ("read" as const),
    enabled: enabledCount > 0,
  }))
}

export async function resyncPluginsForVaultSlug(
  db: Db,
  user: User,
  slug: string,
) {
  const failed: string[] = []
  for (const row of pluginsForVaultSlug(db.installedPlugins(user.id), slug)) {
    try {
      await reapplyPluginConfig(db, user, row)
    } catch (error) {
      failed.push(row.pluginId)
      console.error(
        `plugin ${row.pluginId} vault re-sync failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    }
  }
  return failed
}

// The language rides every plugin config payload, so a language change
// re-syncs every enabled plugin (not slug-filtered like the vault path).
// Failures land in the pending queue through reapplyPluginConfig and flush
// when the desktop next comes up; the caller schedules page-server restarts
// for the ones that did sync.
export async function resyncPluginsForLanguage(db: Db, user: User) {
  const failed: string[] = []
  for (const row of db.installedPlugins(user.id)) {
    if (!row.enabled) continue
    try {
      await reapplyPluginConfig(db, user, row)
    } catch (error) {
      failed.push(row.pluginId)
      console.error(
        `plugin ${row.pluginId} language re-sync failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    }
  }
  return failed
}

// Re-apply every enabled plugin after a desktop recreate: setup commands,
// then binary tools and payload files (fixes installs that ran while the
// desktop was asleep). Registered as the docker onDesktopReady hook; never
// throws.
export async function reapplyPluginSetup(db: Db, userId: string) {
  const user = db.userById(userId)
  const rows = db.installedPlugins(userId)
  const byId = new Map(rows.map(row => [row.pluginId, row]))
  let order: string[]
  try {
    order = dependencyOrder(installedGraph(rows))
  } catch (error) {
    console.error("Plugin setup order unavailable", error)
    order = [...byId.keys()]
  }
  for (const id of order) {
    const row = byId.get(id)
    if (!row?.enabled) continue
    const manifest = row.manifest as PluginManifest
    if (Object.hasOwn(manifest, "worker")) continue
    const commands = manifest.setup?.commands ?? []
    if (commands.length > 0) {
      try {
        const result = await runPluginInitCommands(
          userId,
          row.pluginId,
          commands,
          "boot",
        )
        db.setInstalledPluginApplied(userId, row.pluginId, {
          ...row.applied,
          init: initLogEntry(result) ?? row.applied.init,
        })
        if (!result.ok) {
          console.error(
            `plugin ${row.pluginId} boot setup failed: ${result.output.slice(0, 500)}`,
          )
        }
      } catch (error) {
        console.error(
          `plugin ${row.pluginId} boot setup errored: ${
            error instanceof Error ? error.message : error
          }`,
        )
      }
    }
    const toolFiles = inlineToolFiles(manifest)
    if (toolFiles.length > 0) {
      await syncPluginTools(userId, row.pluginId, toolFiles).catch((error) => {
        console.error(
          `plugin ${row.pluginId} boot tool sync failed: ${
            error instanceof Error ? error.message : error
          }`,
        )
      })
    }
    let bootConfigGuide: string | null | undefined
    if (!manifest.services?.exports && (manifest.files?.length ?? 0) > 0) {
      try {
        const ref = managedPlugin(db, userId, row.pluginId)?.snapshot
        let files: PluginToolFile[]
        const frozen = ref
          ? frozenPlugin(db, ref, row.pluginId, row.version).files
          : undefined
        const react = manifest.dashboard?.pages?.uiRuntime
        if (react && row.source === "local") {
          files = await recoverReactFiles(row, manifest, frozen)
        } else if (frozen) {
          files = frozen
        } else if (row.source === "local" && row.localPath) {
          files = await readLocalPluginFiles(
            userId,
            row.applied.review?.snapshot ?? row.localPath,
            manifest,
          )
        } else {
          const resolved = await resolvePluginFiles(
            db,
            userId,
            row.pluginId,
            row.version,
            manifest,
            undefined,
            row.applied.artifact?.source === "github_release",
            row.applied.artifact?.configGuideSha256,
            row.applied.artifact,
            Boolean(row.applied.configGuide),
            {
              reactPin: row.applied.reactUi?.runtimeDigest,
              marketplace: row.source === "marketplace",
            },
          )
          files = resolved.files
          if (row.applied.configGuide) {
            bootConfigGuide = resolved.configGuide ?? null
          }
        }
        if (react && row.source !== "local")
          files = await recoverReactFiles(row, manifest, files)
        await syncPluginTools(userId, row.pluginId, files)
      } catch (error) {
        console.error(
          `plugin ${row.pluginId} boot file sync failed: ${
            error instanceof Error ? error.message : error
          }`,
        )
      }
    }
    try {
      await prunePluginTools(userId, row.pluginId, [
        ...inlineToolFiles(manifest).map((file) => file.name),
        ...(manifest.services?.exports ? [] : (manifest.files ?? []).map((file) => file.name)),
        // React keeps the verified pair. Legacy local checkouts use live HTML.
        ...(row.applied.reactUi
          ? [
              reactName(row.applied.reactUi),
              reactServerName(row.applied.reactUi),
            ]
          : (!row.localPath ||
                managedPlugin(db, userId, row.pluginId)?.snapshot) &&
              manifest.dashboard?.pages?.ui
            ? [PLUGIN_UI_FILE_NAME]
            : []),
      ])
    } catch (error) {
      console.error(
        `plugin ${row.pluginId} boot tool prune failed: ${
          error instanceof Error ? error.message : error
        }`,
      )
    }
    if (row.applied.configGuide) {
      // Covers installs that ran while the desktop was asleep; the guide file
      // itself lives on the persistent /home volume.
      try {
        const guide =
          bootConfigGuide !== undefined
            ? bootConfigGuide
            : await resolveConfigGuide(
                db,
                userId,
                row.source,
                row.applied.review?.snapshot ?? row.localPath,
                row.pluginId,
                row.version,
                undefined,
                manifest,
                row.applied.artifact,
              )
        if (guide) await syncPluginConfigGuide(userId, row.pluginId, guide)
      } catch (error) {
        console.error(
          `plugin ${row.pluginId} boot config guide sync failed: ${
            error instanceof Error ? error.message : error
          }`,
        )
      }
    }
    if (
      user &&
      ((manifest.permissions?.vaultRead?.length ?? 0) > 0 ||
        (manifest.configs?.length ?? 0) > 0)
    ) {
      // The config file is the regen source for every settings/vault value a
      // plugin reads — rewriting it from the DB at boot heals any write that
      // missed the desktop (saved while asleep, transient exec failure), so a
      // shared vault slug can never stay stale on disk.
      try {
        await reapplyPluginConfig(db, user, row)
      } catch (error) {
        console.error(
          `plugin ${row.pluginId} boot config sync failed: ${
            error instanceof Error ? error.message : error
          }`,
        )
      }
    }
    // Lazy lifecycle: boot never pre-starts page servers. Servers idle out
    // after five quiet minutes; the first dashboard/webhook request after a
    // desktop restart boots them again on demand. The always-on ones are
    // started by the desktop-up hook once this re-apply has put their
    // payload files back (startAlwaysOnPages in plugin-pages.ts).
    const agentsMd = manifest.opencode?.agentsMd
    if (agentsMd) {
      try {
        const wrote = await ensurePluginAgentsMd(userId, row.pluginId, agentsMd)
        await syncOpencodePlugin(userId, {
          addPlugins: [],
          removePlugins: [],
          addMcp: {},
          removeMcp: [],
          addInstructions: [pluginAgentsMdPath(row.pluginId)],
          removeInstructions: [],
        })
        if (wrote) await restartOpencode(userId, { db }).catch(() => {})
      } catch (error) {
        console.error(
          `plugin ${row.pluginId} boot agentsMd sync failed: ${
            error instanceof Error ? error.message : error
          }`,
        )
      }
    }
  }
}
