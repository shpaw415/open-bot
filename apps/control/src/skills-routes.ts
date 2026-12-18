import type { Db, PendingSkillRow, User } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import { writeVikingSkillFile } from "./docker"
import type { EventHub } from "./events"
import { HttpError, httpErrorResponse } from "./http-error"
import { type ActivePackSkill, activePackSkills } from "./pack-references"
import { managedPackDesktopSkillNames } from "./pack-resources-desktop"
import { seedSkillDescriptions } from "./personas"
import { pluginOwnership, pluginSkillGroups } from "./plugin-ownership"
import { sharedVikingActive } from "./team"
import {
  accessibleVikingProjects,
  canWriteCompanySpace,
  resolveUserProjectAccess,
} from "./viking-projects"
import {
  assertSkillInput,
  type createVikingSkills,
  danglingSkillRefs,
  type SkillDetail,
  skillFileContent,
  skillNameError,
} from "./viking-skills"

export type SkillScopeTarget =
  | { kind: "personal" }
  | { kind: "company" }
  | { kind: "project"; slug: string; accountId: string }

export type VikingSkills = ReturnType<typeof createVikingSkills>
export type VikingSkillsFactory = (options?: {
  wake?: boolean
  scope?: SkillScopeTarget
}) => Promise<VikingSkills>

type ResolvedScope = {
  target: SkillScopeTarget
  key: string
  scope: "personal" | "company" | "project" | "pack"
  projectSlug?: string
  projectName?: string
  writable: boolean
  deletable: boolean
  uriFor: (name: string) => string
}

function parseStoredScope(
  db: Db,
  user: User,
  scopeKey: string | undefined,
): SkillScopeTarget | { rejected: string } {
  if (!scopeKey || scopeKey === "personal") return { kind: "personal" }
  if (!sharedVikingActive(db)) {
    return { rejected: "shared OpenViking is disabled" }
  }
  if (scopeKey === "company") {
    if (!canWriteCompanySpace(db, user)) {
      return { rejected: "company shared skills are read-only for your role" }
    }
    return { kind: "company" }
  }
  if (scopeKey.startsWith("project:")) {
    const slug = scopeKey.slice("project:".length)
    const access = resolveUserProjectAccess(db, user, slug)
    if (!access) {
      return {
        rejected: `project "${slug}" no longer exists or access revoked`,
      }
    }
    if (!access.canWrite) {
      return {
        rejected:
          access.project.archivedAt !== null
            ? `project "${slug}" is archived and read-only`
            : `write permission revoked for project "${slug}"`,
      }
    }
    return {
      kind: "project",
      slug: access.project.slug,
      accountId: access.project.accountId,
    }
  }
  return { rejected: `unknown skill scope: ${scopeKey}` }
}

function resolveSkillScope(
  db: Db,
  user: User,
  rawScope: unknown,
  rawProject: unknown,
  action: "read" | "write" | "delete",
): ResolvedScope {
  const scopeStr =
    typeof rawScope === "string" ? rawScope.trim().toLowerCase() : ""
  const projectStr =
    typeof rawProject === "string" ? rawProject.trim().toLowerCase() : ""

  if (!scopeStr || scopeStr === "personal") {
    return {
      target: { kind: "personal" },
      key: "personal",
      scope: "personal",
      writable: true,
      deletable: true,
      uriFor: (name) => `viking://~/skills/${name}/SKILL.md`,
    }
  }
  if (scopeStr === "pack" || scopeStr === "team-pack") {
    if (action !== "read") {
      throw new HttpError(
        403,
        "team pack skills are read-only; edit the team pack instead",
        "skill_forbidden",
      )
    }
    return {
      target: { kind: "personal" },
      key: "pack",
      scope: "pack",
      writable: false,
      deletable: false,
      uriFor: (name) => `pack://${name}/SKILL.md`,
    }
  }
  if (!sharedVikingActive(db)) {
    throw new HttpError(
      400,
      "company and project skill scopes require shared OpenViking in Team mode",
      "shared_viking_disabled",
    )
  }
  if (scopeStr === "company") {
    const writable = canWriteCompanySpace(db, user)
    if (action !== "read" && !writable) {
      throw new HttpError(
        403,
        "company shared skills are read-only for your role",
        "skill_forbidden",
      )
    }
    return {
      target: { kind: "company" },
      key: "company",
      scope: "company",
      writable,
      deletable: writable,
      uriFor: (name) => `viking://agent/skills/${name}/SKILL.md`,
    }
  }
  if (scopeStr === "project") {
    if (!projectStr) {
      throw new HttpError(
        400,
        "project slug is required when scope is project",
        "project_required",
      )
    }
    const access = resolveUserProjectAccess(db, user, projectStr)
    if (!access) {
      throw new HttpError(
        404,
        `project not found or access denied: ${projectStr}`,
        "project_not_found",
      )
    }
    if (action === "write" && !access.canWrite) {
      throw new HttpError(
        403,
        access.project.archivedAt !== null
          ? `project "${access.project.slug}" is archived and read-only`
          : `read-only access to project "${access.project.slug}"`,
        "skill_forbidden",
      )
    }
    if (action === "delete" && !access.canDelete) {
      throw new HttpError(
        403,
        access.project.archivedAt !== null
          ? `project "${access.project.slug}" is archived and read-only`
          : `deleting project skills in "${access.project.slug}" requires project admin role`,
        "skill_forbidden",
      )
    }
    return {
      target: {
        kind: "project",
        slug: access.project.slug,
        accountId: access.project.accountId,
      },
      key: `project:${access.project.slug}`,
      scope: "project",
      projectSlug: access.project.slug,
      projectName: access.project.name,
      writable: access.canWrite,
      deletable: access.canDelete,
      uriFor: (name) =>
        `viking://resources/projects/${access.project.slug}/skills/${name}/SKILL.md`,
    }
  }
  throw new HttpError(
    400,
    'scope must be "personal", "company", "project", or "pack"',
    "skill_scope",
  )
}

function broadcastCatalogChange(
  db: Db,
  hub: EventHub,
  user: User,
  resolved: ResolvedScope,
) {
  if (resolved.scope === "personal") {
    hub.emit(user.id, { type: "catalog.changed" })
    return
  }
  for (const row of db.listUsers()) {
    if (!row.disabled) hub.emit(row.id, { type: "catalog.changed" })
  }
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

export function isSkillsRequest(pathname: string): boolean {
  return pathname === "/api/skills"
}

// Failures after which an authored skill must be kept, not lost (#135):
// OpenViking's model quota (429 during its indexing calls), timeouts, and
// transient 5xx or local client-acquisition errors. Explicit validation/name
// 4xx stay hard failures; accepted revisions retain their diagnostic but are
// not automatically retried forever.
export function retryableSkillError(error: unknown): boolean {
  return (
    !(error instanceof HttpError) || error.status === 429 || error.status >= 500
  )
}

function pendingDetail(row: PendingSkillRow): SkillDetail {
  return { name: row.name, description: row.description, body: row.body }
}

// The sync half of a receipt. `lastError` describes the LAST sync attempt
// only — never the accepted body, which is intact and authoritative — so a
// stale "write failed" line can no longer read as a loss (#234).
function pendingSync(row: PendingSkillRow) {
  return {
    status: row.lastError.startsWith(REJECTED)
      ? "blocked"
      : row.lastError === INDEXING
        ? "awaiting_confirmation"
        : row.lastError
          ? "retrying"
          : "in_progress",
    attempts: row.attempts,
    updatedAt: row.updatedAt,
    lastError: row.lastError || undefined,
  }
}

// One bounded retry for a transient read failure (#179): an empty reply or
// a timeout is usually followed by a normal answer.
async function readSkill(skills: VikingSkills, name: string) {
  try {
    return await skills.get(name)
  } catch (error) {
    if (!(error instanceof HttpError) || error.status < 500) throw error
    await new Promise((resolve) => setTimeout(resolve, readRetryDelayMs()))
    return skills.get(name)
  }
}

// Serialize upstream writes per user, including renames/deletes, and coalesce
// read-triggered flushes. Reads of the durable row never wait for this queue.
const syncQueues = new WeakMap<Db, Map<string, Promise<unknown>>>()
const flushes = new WeakMap<Db, Map<string, Promise<number>>>()
const deleting = new WeakMap<Db, Set<string>>()
const INDEXING = "Write accepted by OpenViking; awaiting read-back confirmation"
const REJECTED = "OpenViking rejected this revision: "
const RECEIPT_BUDGET_MS = 250
// A pending read waits this long for its own reconciliation before answering
// from the durable copy (#234): one upstream read (~20 ms) usually proves a
// revision that already landed, so the read answers "synced" instead of
// printing the previous attempt's failure over a body that is in place.
const RECONCILE_BUDGET_MS = 600
// Read at call time so tests can tighten them.
const reconcileBudgetMs = () =>
  Number(process.env.OPEN_BOT_SKILL_RECONCILE_BUDGET_MS ?? RECONCILE_BUDGET_MS)
const readRetryDelayMs = () =>
  Number(process.env.OPEN_BOT_SKILL_READ_RETRY_MS ?? 300)

function serializeSkills<T>(
  db: Db,
  userId: string,
  run: () => Promise<T>,
): Promise<T> {
  let queues = syncQueues.get(db)
  if (!queues) {
    queues = new Map()
    syncQueues.set(db, queues)
  }
  const job = (queues.get(userId) ?? Promise.resolve())
    .catch(() => {})
    .then(run)
  queues.set(userId, job)
  const cleanup = () => {
    if (queues.get(userId) === job) queues.delete(userId)
  }
  void job.then(cleanup, cleanup)
  return job
}

function currentRevision(db: Db, row: PendingSkillRow): boolean {
  const current = db.pendingSkill(row.userId, row.name, row.scope ?? "personal")
  return (
    !!current &&
    current.updatedAt === row.updatedAt &&
    current.body === row.body &&
    current.description === row.description &&
    current.previousName === row.previousName
  )
}

async function quickResult<T>(
  job: Promise<T>,
  budgetMs = RECEIPT_BUDGET_MS,
): Promise<{ value: T } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      job.then((value) => ({ value })),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function mirrorSkill(
  userId: string,
  detail: SkillDetail,
  previousName = "",
) {
  await writeVikingSkillFile(userId, detail.name, skillFileContent(detail))
    .then(() =>
      previousName && previousName !== detail.name
        ? writeVikingSkillFile(userId, previousName, null)
        : undefined,
    )
    .catch(() => {})
}

// Skills installed before the single-file guard (or written straight
// into OpenViking) can still send readers to companion files that do
// not exist on disk (#131). Reads name them instead of letting the
// agent discover the dead end mid-task; saves reject them (#127).
export function withDanglingWarning<T extends SkillDetail>(detail: T) {
  const danglingRefs = danglingSkillRefs(detail.body)
  if (danglingRefs.length === 0) return detail
  return {
    ...detail,
    danglingRefs,
    warning: `${detail.name} references files that do not ship with this single-file skill (${danglingRefs.join(", ")}); those files are not on disk — inline their content into the skill body (re-save with ob-skill) or treat those steps as unavailable.`,
  }
}

// Reconcile first: an accepted-but-unindexed write needs reads, not another
// write. Keep the local body until the exact upstream revision is proven.
async function flushPendingSkill(
  db: Db,
  user: User,
  skills: VikingSkills,
  row: PendingSkillRow,
): Promise<boolean> {
  const detail = pendingDetail(row)
  if (!currentRevision(db, row)) return false
  if (row.lastError.startsWith(REJECTED)) return false
  try {
    const remote = await skills.get(row.name).catch(() => null)
    const landed =
      remote !== null && skillFileContent(remote) === skillFileContent(detail)
    if (!currentRevision(db, row)) return false
    if (!landed) {
      if (row.lastError === INDEXING) return false
      const saved = await skills.save(detail, row.previousName)
      if (saved?.confirmed === false) {
        db.updatePendingSkillAttempt(row, INDEXING)
        if (
          currentRevision(db, row) &&
          (row.scope ?? "personal") === "personal"
        )
          await mirrorSkill(user.id, detail, row.previousName)
        return false
      }
    } else if (row.previousName && row.previousName !== row.name) {
      await skills.remove(row.previousName)
    }
  } catch (error) {
    db.updatePendingSkillAttempt(
      row,
      `${retryableSkillError(error) ? "" : REJECTED}${error instanceof Error ? error.message : "save failed"}`.slice(
        0,
        300,
      ),
    )
    return false
  }
  if (!currentRevision(db, row)) return false
  // Clear the row the moment the landing is proven: a pending read
  // reconciles against this row, and the file mirror below is a best-effort
  // docker exec (150 ms on an idle host, seconds on a loaded desktop) that
  // must not delay that answer (#234).
  if (!(await db.deletePendingSkillRevision(row))) return false
  if ((row.scope ?? "personal") === "personal") {
    void mirrorSkill(user.id, detail, row.previousName)
  }
  return true
}

/** Retries every pending skill save for a user (desktop wake). */
export function flushPendingSkills(
  db: Db,
  user: User,
  makeClient: VikingSkillsFactory,
): Promise<number> {
  let pending = flushes.get(db)
  if (!pending) {
    pending = new Map()
    flushes.set(db, pending)
  }
  const existing = pending.get(user.id)
  if (existing) return existing
  const job = serializeSkills(db, user.id, async () => {
    const rows = db.pendingSkills(user.id)
    if (rows.length === 0) return 0
    const clients = new Map<string, VikingSkills>()
    let synced = 0
    for (const row of rows) {
      const key = row.scope ?? "personal"
      const target = parseStoredScope(db, user, key)
      if ("rejected" in target) {
        if (!row.lastError.startsWith(REJECTED)) {
          db.updatePendingSkillAttempt(
            row,
            `${REJECTED}${target.rejected}`.slice(0, 300),
          )
        }
        continue
      }
      let skills = clients.get(key)
      if (!skills) {
        skills = await makeClient({ wake: false, scope: target })
        clients.set(key, skills)
      }
      if (await flushPendingSkill(db, user, skills, row)) synced++
    }
    return synced
  })
  pending.set(user.id, job)
  const cleanup = () => {
    if (pending.get(user.id) === job) pending.delete(user.id)
  }
  void job.then(cleanup, cleanup)
  return job
}

// Custom skills live in the desktop's OpenViking; this handler is their one
// editor surface — the dashboard Skills tab and, over the LLM token, the
// ob-skill CLI. `makeClient` returns the scoped Viking client; background
// sync requests wake:false so an outbox flush cannot await its own wake hook.
export async function handleSkills(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: EventHub,
  makeClient: VikingSkillsFactory,
): Promise<Response> {
  try {
    return await skillsRoutes(req, url, db, user, hub, makeClient)
  } catch (error) {
    // Same shape the routes produced inline (validation threw to the
    // server-level handler); kept here so the handler is self-contained.
    return httpErrorResponse(error)
  }
}

const packSkillQueryPattern =
  /^[A-Za-z0-9_-]{1,64}(?:\/[A-Za-z0-9_-]{1,64})?$/

function managedPackSkillRuntimeNames(
  db: Db,
  userId: string,
  packSkills = activePackSkills(db, userId),
) {
  const names = managedPackDesktopSkillNames(db, userId)
  for (const s of packSkills) names.add(s.runtimeName)
  return names
}

function findPackSkill(
  packSkills: ActivePackSkill[],
  query: string,
):
  | { status: "found"; skill: ActivePackSkill }
  | { status: "ambiguous"; matches: ActivePackSkill[] }
  | { status: "missing" } {
  const byRuntime = packSkills.find((s) => s.runtimeName === query)
  if (byRuntime) return { status: "found", skill: byRuntime }
  const exact = packSkills.filter(
    (s) => s.name === query || s.aliases.includes(query),
  )
  if (exact.length === 1 && exact[0]) return { status: "found", skill: exact[0] }
  if (exact.length > 1) return { status: "ambiguous", matches: exact }
  const lower = query.toLowerCase()
  const folded = packSkills.filter(
    (s) =>
      s.name.toLowerCase() === lower ||
      s.runtimeName.toLowerCase() === lower ||
      s.aliases.some((alias) => alias.toLowerCase() === lower),
  )
  if (folded.length === 1 && folded[0])
    return { status: "found", skill: folded[0] }
  if (folded.length > 1) return { status: "ambiguous", matches: folded }
  return { status: "missing" }
}

function packSkillDetailResponse(skill: ActivePackSkill) {
  return json(
    withDanglingWarning({
      name: skill.name,
      runtimeName: skill.runtimeName,
      aliases: skill.aliases,
      description: skill.description,
      body: skill.body,
      scope: "pack" as const,
      teamPack: { id: skill.packId, name: skill.packName },
      writable: false,
      deletable: false,
      state: "synced",
    }),
  )
}

function packSkillAmbiguousResponse(name: string, matches: ActivePackSkill[]) {
  const choices = matches
    .map((m) => `${m.runtimeName} (${m.packName})`)
    .join(", ")
  return json(
    {
      error: `multiple team packs define skill "${name}": ${choices}; pass the exact runtime name`,
      code: "skill_ambiguous",
      candidates: matches.map((m) => ({
        name: m.name,
        runtimeName: m.runtimeName,
        packId: m.packId,
        packName: m.packName,
      })),
    },
    409,
  )
}

async function skillsRoutes(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: EventHub,
  makeClient: VikingSkillsFactory,
): Promise<Response> {
  if (req.method === "GET") {
    const name = url.searchParams.get("name")?.trim() ?? ""
    const rawScope = url.searchParams.get("scope")?.trim() ?? ""
    const rawProject = url.searchParams.get("project")?.trim() ?? ""
    const explicitScope = rawScope
      ? resolveSkillScope(db, user, rawScope, rawProject, "read")
      : null
    const packSkills = activePackSkills(db, user.id)
    if (name) {
      if (explicitScope?.scope === "pack") {
        if (!packSkillQueryPattern.test(name))
          return json(
            {
              error:
                "name must be a skill slug, pack-slug/skill, or runtime name",
            },
            400,
          )
        const hit = findPackSkill(packSkills, name)
        if (hit.status === "found") return packSkillDetailResponse(hit.skill)
        if (hit.status === "ambiguous")
          return packSkillAmbiguousResponse(name, hit.matches)
        return json(
          { error: `skill not found: ${name}`, code: "skill_not_found" },
          404,
        )
      }
      if (!explicitScope) {
        const byRuntime = packSkills.find((s) => s.runtimeName === name)
        if (byRuntime) return packSkillDetailResponse(byRuntime)
      }
      const nameError = skillNameError(name)
      if (nameError) {
        if (!explicitScope && packSkillQueryPattern.test(name)) {
          const hit = findPackSkill(packSkills, name)
          if (hit.status === "found") return packSkillDetailResponse(hit.skill)
          if (hit.status === "ambiguous")
            return packSkillAmbiguousResponse(name, hit.matches)
        }
        return json({ error: nameError }, 400)
      }
    }
    if (name) {
      const scope =
        explicitScope ?? resolveSkillScope(db, user, "personal", "", "read")
      const pendingResponse = (pending: PendingSkillRow, s: ResolvedScope) => {
        void flushPendingSkills(db, user, makeClient)
          .then((synced) => {
            if (synced) broadcastCatalogChange(db, hub, user, s)
          })
          .catch(() => {})
        return json(
          withDanglingWarning({
            ...pendingDetail(pending),
            scope: s.scope,
            ...(s.projectSlug ? { projectSlug: s.projectSlug } : {}),
            writable: s.writable,
            deletable: s.deletable,
            state: "accepted",
            pending: true,
            revision: pending.updatedAt,
            sync: pendingSync(pending),
            syncError: pending.lastError || undefined,
          }),
        )
      }
      const pending = db.pendingSkill(user.id, name, scope.key)
      if (pending) {
        const landed = await quickResult(
          flushPendingSkills(db, user, makeClient)
            .then(() => db.pendingSkill(user.id, name, scope.key) === null)
            .catch(() => false),
          reconcileBudgetMs(),
        )
        if (landed?.value !== true)
          return pendingResponse(
            db.pendingSkill(user.id, name, scope.key) ?? pending,
            scope,
          )
        broadcastCatalogChange(db, hub, user, scope)
      }
      let skills: VikingSkills | undefined
      try {
        skills = await makeClient({ scope: scope.target })
        const remote = await readSkill(skills, name)
        const latest = db.pendingSkill(user.id, name, scope.key)
        if (!latest && scope.scope === "personal" && remote.name === name)
          reconcilePluginWarnings(db, user.id, remote)
        return latest
          ? pendingResponse(latest, scope)
          : json(
              withDanglingWarning({
                ...remote,
                scope: scope.scope,
                ...(scope.projectSlug
                  ? { projectSlug: scope.projectSlug }
                  : {}),
                writable: scope.writable,
                deletable: scope.deletable,
                state: "synced",
              }),
            )
      } catch (error) {
        const latest = db.pendingSkill(user.id, name, scope.key)
        if (latest) return pendingResponse(latest, scope)
        if (
          error instanceof HttpError &&
          error.status === 404 &&
          !explicitScope &&
          sharedVikingActive(db)
        ) {
          const companyScope = resolveSkillScope(
            db,
            user,
            "company",
            "",
            "read",
          )
          const companyPending = db.pendingSkill(
            user.id,
            name,
            companyScope.key,
          )
          if (companyPending)
            return pendingResponse(companyPending, companyScope)
          try {
            const companyClient = await makeClient({
              scope: companyScope.target,
            })
            const remote = await readSkill(companyClient, name)
            return json(
              withDanglingWarning({
                ...remote,
                scope: "company",
                writable: companyScope.writable,
                state: "synced",
              }),
            )
          } catch {
            // fall through to accessible projects
          }
          for (const access of accessibleVikingProjects(db, user, false)) {
            const projScope = resolveSkillScope(
              db,
              user,
              "project",
              access.project.slug,
              "read",
            )
            const projPending = db.pendingSkill(user.id, name, projScope.key)
            if (projPending) return pendingResponse(projPending, projScope)
            try {
              const projClient = await makeClient({ scope: projScope.target })
              const remote = await readSkill(projClient, name)
              return json(
                withDanglingWarning({
                  ...remote,
                  scope: "project",
                  projectSlug: access.project.slug,
                  writable: projScope.writable,
                  state: "synced",
                }),
              )
            } catch {
              // continue searching projects
            }
          }
        }
        if (!explicitScope) {
          const hit = findPackSkill(packSkills, name)
          if (hit.status === "found") return packSkillDetailResponse(hit.skill)
          if (hit.status === "ambiguous")
            return packSkillAmbiguousResponse(name, hit.matches)
        }
        if (error instanceof HttpError && error.status === 404 && skills) {
          const listed = await skills.list().catch(() => null)
          if (listed?.some((skill) => skill.name === name))
            return json(
              {
                error: `OpenViking lists ${name} but returns no body for it: its index is stale or a replace is still settling. Wait a minute and read again (ob-skill get ${name}); do not re-save or delete it to recover the read.`,
                code: "skill_stale_index",
                staleIndex: true,
                retryable: true,
              },
              404,
            )
          return json(
            { error: `skill not found: ${name}`, code: "skill_not_found" },
            404,
          )
        }
        throw error
      }
    }
    const ownership = pluginOwnership(db, user.id)
    const groups = pluginSkillGroups(db, user.id)
    const isShared = sharedVikingActive(db)
    const includePersonal = !explicitScope || explicitScope.scope === "personal"
    const includeCompany =
      isShared && (!explicitScope || explicitScope.scope === "company")
    const includePack = !explicitScope || explicitScope.scope === "pack"
    const projectScopes = isShared
      ? explicitScope
        ? explicitScope.scope === "project"
          ? [explicitScope]
          : []
        : accessibleVikingProjects(db, user, false).map((access) =>
            resolveSkillScope(db, user, "project", access.project.slug, "read"),
          )
      : []

    const packRuntimeNames = managedPackSkillRuntimeNames(
      db,
      user.id,
      packSkills,
    )
    const packItems = includePack
      ? packSkills.map((skill) => ({
          name: skill.name,
          runtimeName: skill.runtimeName,
          aliases: skill.aliases,
          description: skill.description,
          scope: "pack" as const,
          teamPack: { id: skill.packId, name: skill.packName },
          writable: false,
          deletable: false,
          group: null,
          seed: false,
        }))
      : []

    if (explicitScope?.scope === "pack") {
      return json({
        sharedViking: isShared,
        companyWrite: isShared ? canWriteCompanySpace(db, user) : false,
        skills: packItems,
      })
    }

    let sharedListFailed = false
    const catalog = (async () => {
      const [personalListed, seeds, companyListed, projectLists] =
        await Promise.all([
          includePersonal
            ? makeClient({ scope: { kind: "personal" } }).then((c) => c.list())
            : Promise.resolve([]),
          includePersonal
            ? seedSkillDescriptions(user.id).catch(
                () => new Map<string, string>(),
              )
            : Promise.resolve(new Map<string, string>()),
          includeCompany
            ? explicitScope
              ? makeClient({ scope: { kind: "company" } }).then((c) => c.list())
              : makeClient({ scope: { kind: "company" } })
                  .then((c) => c.list())
                  .catch(() => {
                    sharedListFailed = true
                    return []
                  })
            : Promise.resolve([]),
          Promise.all(
            projectScopes.map(async (ps) => ({
              scope: ps,
              items: explicitScope
                ? await makeClient({ scope: ps.target }).then((c) => c.list())
                : await makeClient({ scope: ps.target })
                    .then((c) => c.list())
                    .catch(() => {
                      sharedListFailed = true
                      return []
                    }),
            })),
          ),
        ])
      return { personalListed, seeds, companyListed, projectLists }
    })()
    const pendingRowsAll = db.pendingSkills(user.id)
    const pendingForRequest = explicitScope
      ? pendingRowsAll.filter(
          (row) => (row.scope ?? "personal") === explicitScope.key,
        )
      : pendingRowsAll
    const fetched = pendingForRequest.length
      ? await quickResult(catalog.catch(() => null))
      : packItems.length
        ? { value: await catalog.catch(() => null) }
        : { value: await catalog }
    const partial = !fetched?.value || sharedListFailed
    const { personalListed, seeds, companyListed, projectLists } =
      fetched?.value ?? {
        personalListed: [],
        seeds: new Map<string, string>(),
        companyListed: [],
        projectLists: [],
      }
    const personalPending = pendingRowsAll.filter(
      (row) => (row.scope ?? "personal") === "personal",
    )
    const seenPersonal = new Set(personalListed.map((skill) => skill.name))
    const personalPendingByName = new Map(
      personalPending.map((row) => [row.name, row]),
    )
    const companyWritable = isShared ? canWriteCompanySpace(db, user) : false
    const companyPending = pendingRowsAll.filter(
      (row) => row.scope === "company",
    )
    const companyPendingByName = new Map(
      companyPending.map((row) => [row.name, row]),
    )
    const seenCompany = new Set(companyListed.map((s) => s.name))

    const sharedItems = [
      ...companyListed.map((skill) => {
        const pending = companyPendingByName.get(skill.name)
        return {
          ...skill,
          ...(pending
            ? { description: pending.description, pending: true }
            : {}),
          aliases: [`company/${skill.name}`],
          scope: "company" as const,
          writable: companyWritable,
          deletable: companyWritable,
          group: null,
          seed: false,
        }
      }),
      ...(includeCompany
        ? companyPending
            .filter((row) => !seenCompany.has(row.name))
            .map((row) => ({
              name: row.name,
              description: row.description,
              aliases: [`company/${row.name}`],
              scope: "company" as const,
              writable: companyWritable,
              deletable: companyWritable,
              group: null,
              seed: false,
              pending: true,
            }))
        : []),
      ...projectLists.flatMap(({ scope: ps, items }) => {
        const projPending = pendingRowsAll.filter((r) => r.scope === ps.key)
        const projPendingByName = new Map(projPending.map((r) => [r.name, r]))
        const seenProj = new Set(items.map((s) => s.name))
        return [
          ...items.map((skill) => {
            const pending = projPendingByName.get(skill.name)
            return {
              ...skill,
              ...(pending
                ? { description: pending.description, pending: true }
                : {}),
              ...(ps.projectSlug
                ? { aliases: [`project/${ps.projectSlug}/${skill.name}`] }
                : {}),
              scope: "project" as const,
              projectSlug: ps.projectSlug,
              projectName: ps.projectName,
              writable: ps.writable,
              deletable: ps.deletable,
              group: null,
              seed: false,
            }
          }),
          ...projPending
            .filter((row) => !seenProj.has(row.name))
            .map((row) => ({
              name: row.name,
              description: row.description,
              ...(ps.projectSlug
                ? { aliases: [`project/${ps.projectSlug}/${row.name}`] }
                : {}),
              scope: "project" as const,
              projectSlug: ps.projectSlug,
              projectName: ps.projectName,
              writable: ps.writable,
              deletable: ps.deletable,
              group: null,
              seed: false,
              pending: true,
            })),
        ]
      }),
    ]

    const partialNote = !fetched?.value
      ? pendingForRequest.length > 0 && packItems.length > 0
        ? "OpenViking catalog unavailable; showing durable pending and team pack skills"
        : pendingForRequest.length > 0
          ? "OpenViking catalog unavailable; showing durable pending skills"
          : "OpenViking catalog unavailable; showing team pack skills"
      : "Some shared OpenViking scopes were unavailable; showing remaining skills"

    return json({
      ...(partial
        ? {
            partial: true,
            note: partialNote,
          }
        : {}),
      sharedViking: isShared,
      companyWrite: companyWritable,
      skills: [
        ...(includePersonal
          ? [
              ...personalListed.map((skill) => {
                const plugin = ownership.skillByName.get(skill.name)
                const group = groups.get(skill.name) ?? null
                const pending = personalPendingByName.get(skill.name)
                return {
                  ...skill,
                  ...(pending
                    ? { description: pending.description, pending: true }
                    : {}),
                  aliases: [`personal/${skill.name}`],
                  scope: "personal" as const,
                  writable: true,
                  deletable: true,
                  group,
                  seed: false,
                  plugin: plugin ?? undefined,
                }
              }),
              ...personalPending
                .filter((row) => !seenPersonal.has(row.name))
                .map((row) => ({
                  name: row.name,
                  description: row.description,
                  aliases: [`personal/${row.name}`],
                  scope: "personal" as const,
                  writable: true,
                  deletable: true,
                  group: groups.get(row.name) ?? null,
                  seed: false,
                  pending: true,
                })),
              ...[...seeds.entries()]
                .filter(
                  ([seedName]) =>
                    !seenPersonal.has(seedName) &&
                    !packRuntimeNames.has(seedName),
                )
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([seedName, description]) => ({
                  name: seedName,
                  description,
                  aliases: [`builtin/${seedName}`],
                  scope: "personal" as const,
                  writable: false,
                  deletable: false,
                  group: null,
                  seed: true,
                })),
            ]
          : []),
        ...packItems,
        ...sharedItems,
      ],
    })
  }
  if (req.method === "PUT") {
    const body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null
    if (!body) return json({ error: "invalid json" }, 400)
    const previousName = String(body.previousName ?? "").trim()
    const scope = resolveSkillScope(
      db,
      user,
      body.scope,
      body.project ?? body.projectSlug,
      previousName && previousName !== String(body.name ?? "").trim()
        ? "delete"
        : "write",
    )
    const input = {
      name: String(body.name ?? "").trim(),
      description: String(body.description ?? "").trim(),
      body: String(body.body ?? ""),
    }
    assertSkillInput(input)
    if (scope.scope === "personal") {
      const packRuntimeNames = managedPackSkillRuntimeNames(db, user.id)
      if (
        packRuntimeNames.has(input.name) ||
        (previousName && packRuntimeNames.has(previousName))
      ) {
        throw new HttpError(
          403,
          "team pack skills are read-only; edit the team pack instead",
          "skill_forbidden",
        )
      }
    }
    if (body.createOnly === true) {
      const skills = await makeClient({ scope: scope.target })
      const [catalog, seeds] = await Promise.all([
        skills.list(),
        scope.scope === "personal"
          ? seedSkillDescriptions(user.id)
          : Promise.resolve(new Map<string, string>()),
      ])
      const scopePendingExists =
        scope.scope === "personal"
          ? Boolean(db.pendingSkill(user.id, input.name, scope.key))
          : db
              .pendingSkillsByScope(scope.key)
              .some((row) => row.name === input.name)
      if (
        previousName ||
        catalog.some((s) => s.name === input.name) ||
        seeds.has(input.name) ||
        scopePendingExists ||
        (scope.scope === "personal" &&
          pluginOwnership(db, user.id).skillByName.has(input.name))
      )
        return json(
          {
            error: "Skill already exists. Choose a new name.",
            code: "skill_exists",
          },
          409,
        )
    }
    if (previousName) {
      const previousError = skillNameError(previousName)
      if (previousError) return json({ error: previousError }, 400)
    }
    const deleteKey = (name: string) => `${user.id}\0${scope.key}\0${name}`
    if (
      deleting.get(db)?.has(deleteKey(input.name)) ||
      (previousName && deleting.get(db)?.has(deleteKey(previousName)))
    )
      return json(
        {
          error: "skill deletion is in progress; wait for its receipt",
          code: "skill_busy",
        },
        409,
      )
    const pendingRenames = db.pendingSkills(user.id, scope.key)
    if (
      pendingRenames.some(
        (row) =>
          row.name !== input.name &&
          (row.previousName === input.name ||
            (previousName && row.previousName === previousName)),
      ) ||
      (previousName &&
        previousName !== input.name &&
        db.pendingSkill(user.id, previousName, scope.key))
    )
      return json(
        {
          error:
            "a pending skill save/rename owns this name; wait for synchronization",
          code: "skill_busy",
        },
        409,
      )
    const carriedDir =
      scope.scope === "personal" && previousName && previousName !== input.name
        ? (db
            .catalogDirItems(user.id, "skill")
            .find((row) => row.name === previousName)?.dirId ?? null)
        : null
    const priorPending = db.pendingSkill(user.id, input.name, scope.key)
    const parkedAt = Math.max(Date.now(), (priorPending?.updatedAt ?? 0) + 1)
    const revision: PendingSkillRow = {
      userId: user.id,
      scope: scope.key,
      name: input.name,
      previousName: previousName || (priorPending?.previousName ?? ""),
      description: input.description,
      body: input.body,
      attempts: priorPending?.attempts ?? 0,
      lastError: "",
      createdAt: priorPending?.createdAt ?? parkedAt,
      updatedAt: parkedAt,
    }
    db.setPendingSkill(revision)
    broadcastCatalogChange(db, hub, user, scope)
    const uri = scope.uriFor(input.name)
    const pendingReceipt = () =>
      json({
        ok: true,
        status: "pending",
        state: "accepted",
        pending: true,
        confirmed: false,
        scope: scope.scope,
        ...(scope.projectSlug ? { projectSlug: scope.projectSlug } : {}),
        uri,
        revision: revision.updatedAt,
        note: `${input.name} is stored durably in the control plane; ob-skill get already returns the accepted body. OpenViking synchronization continues separately and retries on read, periodically while running, and on wake. Do not retry the save.`,
      })
    let acknowledged = false
    const job = serializeSkills(db, user.id, async () => {
      if (!currentRevision(db, revision)) return pendingReceipt()
      let saved: { confirmed: boolean } | undefined
      try {
        const skills = await makeClient({ wake: false, scope: scope.target })
        if (!currentRevision(db, revision)) return pendingReceipt()
        saved = await skills.save(input, revision.previousName)
      } catch (error) {
        if (
          !retryableSkillError(error) &&
          !acknowledged &&
          currentRevision(db, revision)
        ) {
          if (db.deletePendingSkillRevision(revision) && priorPending)
            db.setPendingSkill(priorPending)
          return httpErrorResponse(error)
        }
        db.updatePendingSkillAttempt(
          revision,
          `${retryableSkillError(error) ? "" : REJECTED}${error instanceof Error ? error.message : "save failed"}`.slice(
            0,
            300,
          ),
        )
        return pendingReceipt()
      }
      if (!currentRevision(db, revision)) return pendingReceipt()
      if (saved?.confirmed === false)
        db.updatePendingSkillAttempt(revision, INDEXING)
      if (scope.scope === "personal") {
        await mirrorSkill(user.id, input, revision.previousName)
      }
      if (saved?.confirmed === false) return pendingReceipt()
      if (!db.deletePendingSkillRevision(revision)) return pendingReceipt()
      broadcastCatalogChange(db, hub, user, scope)
      return json({
        ok: true,
        status: "committed",
        state: "synced",
        confirmed: true,
        scope: scope.scope,
        ...(scope.projectSlug ? { projectSlug: scope.projectSlug } : {}),
        uri,
        revision: revision.updatedAt,
      })
    }).catch((error) => {
      db.updatePendingSkillAttempt(
        revision,
        (error instanceof Error ? error.message : "sync failed").slice(0, 300),
      )
      return pendingReceipt()
    })
    const fast = await quickResult(job)
    acknowledged = true
    if (
      scope.scope === "personal" &&
      (!fast || fast.value.ok) &&
      previousName &&
      previousName !== input.name
    ) {
      db.setCatalogDirItem(user.id, "skill", input.name, carriedDir)
      db.removeCatalogDirItems(user.id, "skill", [previousName])
    }
    return fast?.value ?? pendingReceipt()
  }
  if (req.method === "DELETE") {
    const body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null
    if (!body) return json({ error: "invalid json" }, 400)
    const scope = resolveSkillScope(
      db,
      user,
      body.scope,
      body.project ?? body.projectSlug,
      "delete",
    )
    const name = String(body.name ?? "").trim()
    const nameError = skillNameError(name)
    if (nameError) return json({ error: nameError }, 400)
    if (
      scope.scope === "personal" &&
      managedPackSkillRuntimeNames(db, user.id).has(name)
    ) {
      throw new HttpError(
        403,
        "team pack skills are read-only; edit the team pack instead",
        "skill_forbidden",
      )
    }
    if (
      db
        .pendingSkills(user.id, scope.key)
        .some((row) => row.name !== name && row.previousName === name)
    )
      return json(
        {
          error: "a pending rename owns this skill; wait for synchronization",
          code: "skill_busy",
        },
        409,
      )
    let deletes = deleting.get(db)
    if (!deletes) {
      deletes = new Set()
      deleting.set(db, deletes)
    }
    const key = `${user.id}\0${scope.key}\0${name}`
    if (deletes.has(key))
      return json(
        { error: "skill deletion is already in progress", code: "skill_busy" },
        409,
      )
    deletes.add(key)
    try {
      const skills = await makeClient({ scope: scope.target })
      return await serializeSkills(db, user.id, async () => {
        await skills.remove(name)
        db.deletePendingSkill(user.id, name, scope.key)
        if (scope.scope === "personal") {
          db.removeCatalogDirItems(user.id, "skill", [name])
          await writeVikingSkillFile(user.id, name, null).catch(() => {})
        }
        broadcastCatalogChange(db, hub, user, scope)
        return json({ ok: true })
      })
    } finally {
      deletes.delete(key)
    }
  }
  return json({ error: "not found" }, 404)
}

// A persona reference only needs a readable name. A timed-out install
// needs proof of the actual revision before recording uninstall ownership.
function reconcilePluginWarnings(db: Db, userId: string, remote: SkillDetail) {
  const rows = db.installedPlugins(userId)
  for (const row of rows) {
    const { warnings, skills } = row.applied
    if (!row.enabled || !warnings?.length) continue
    const declared = (row.manifest as PluginManifest).skills?.find(
      (s) => s.name === remote.name,
    )
    const confirmed =
      declared &&
      declared.body.trim() === remote.body.trim() &&
      declared.description.trim() === remote.description.trim() &&
      !rows.some(
        (other) => other !== row && other.applied.skills.includes(remote.name),
      )
    let recovered = false
    const remaining = warnings.filter((w) => {
      if (
        w.startsWith('persona "') &&
        w.endsWith(`" allows unknown skill "${remote.name}"`)
      )
        return false
      if (
        confirmed &&
        w.startsWith(
          `plugin skill ${remote.name} could not be synced to OpenViking:`,
        )
      ) {
        recovered = true
        return false
      }
      return true
    })
    if (remaining.length === warnings.length) continue
    db.setInstalledPluginApplied(userId, row.pluginId, {
      ...row.applied,
      warnings: remaining,
      skills:
        recovered && !skills.includes(remote.name)
          ? [...skills, remote.name]
          : skills,
    })
    if (recovered)
      void writeVikingSkillFile(
        userId,
        remote.name,
        skillFileContent(remote),
      ).catch(() => {})
  }
}

export type { SkillDetail }
