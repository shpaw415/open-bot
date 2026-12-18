import type { Db, User } from "@open-bot/db"
import {
  backupIdOk,
  hasSharedVikingInBackup,
  loadBackupConfig,
  restoreSharedVikingVolume,
  withRestoreSource,
} from "./backup"
import { csrfErrorForCookieMutation } from "./backup-api"
import {
  ensureSharedProjectVolume,
  sharedVikingRunning,
  withSharedVikingStopped,
} from "./docker"
import type { EventHub } from "./events"
import { broadcastUpdatedDraftsSince } from "./thread-drafts"
import { HttpError } from "./http-error"
import { scheduleSharedProjectSync, sharedProjectPath } from "./shared-projects"
import {
  announceTeamChange,
  getTeamConfig,
  normalizeExternalVikingUrl,
  sharedVikingActive,
} from "./team"
import { importPersonalVikingToShared } from "./viking-migrate"
import {
  assertProjectInput,
  isProjectRole,
  projectAccountId,
  projectVirtualRoot,
} from "./viking-projects"
import {
  getSharedVikingFullStatus,
  getSharedVikingRebuildStatus,
  invalidateVikingIndexCache,
  startSharedVikingRebuild,
} from "./viking-rebuild"
import {
  adminApplyWaitMs,
  ensureManagedSharedViking,
  resolveSharedVikingSpec,
  scheduleSharedVikingJob,
  testSharedVikingConnection,
  waitForJob,
} from "./viking-shared"
import {
  buildUpstreamHeaders,
  ensureUpstreamAccountIdentity,
  evictVikingAccountUserCache,
  resetVikingAccountCache,
  resolveSharedVikingUpstream,
  vikingEmployeeUserId,
} from "./viking-target"
import { COMPANY_ACCOUNT_ID } from "./viking-uri"
import { deleteVikingAccount, removeVikingAccountUser } from "./viking-user"
import { redactSecrets } from "./watchdog-rules"

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

async function readJson(req: Request) {
  return (await req.json().catch(() => ({}))) as Record<string, unknown>
}

export async function cleanupDepartedEmployeeViking(
  db: Db,
  userId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!sharedVikingActive(db)) return
  try {
    const upstream = await resolveSharedVikingUpstream(db)
    const empUserId = vikingEmployeeUserId(userId)
    const headers = await buildUpstreamHeaders(
      upstream,
      {
        accountId: COMPANY_ACCOUNT_ID,
        userId: empUserId,
        role: "admin",
      },
      fetchImpl,
    )
    await fetchImpl(
      `${upstream.baseUrl}/api/v1/fs?uri=${encodeURIComponent(`viking://user/${empUserId}`)}&recursive=true`,
      {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(15_000),
      },
    ).catch(() => {})
    if (upstream.authMode === "api_key") {
      await removeVikingAccountUser(
        upstream.baseUrl,
        upstream.rootKey,
        COMPANY_ACCOUNT_ID,
        empUserId,
        fetchImpl,
      ).catch(() => {})
      for (const project of db.listVikingProjects(true)) {
        await removeVikingAccountUser(
          upstream.baseUrl,
          upstream.rootKey,
          project.accountId,
          empUserId,
          fetchImpl,
        ).catch(() => {})
      }
    }
  } catch {
    // best-effort: deleting the user in open-bot never blocks on OpenViking
  }
}

function projectWithMembers(
  db: Db,
  project: ReturnType<Db["listVikingProjects"]>[number],
  emails: Map<string, { email: string; role: string; disabled: boolean }>,
) {
  const members = db.vikingProjectMembers(project.id).map((m) => {
    const user = emails.get(m.userId)
    return {
      userId: m.userId,
      email: user?.email ?? m.userId,
      userRole: user?.role ?? "user",
      disabled: user?.disabled ?? false,
      role: m.role,
      addedBy: m.addedBy,
      addedAt: m.addedAt,
    }
  })
  return {
    id: project.id,
    slug: project.slug,
    name: project.name,
    description: project.description,
    visibility: project.visibility,
    accountId: project.accountId,
    uri: projectVirtualRoot(project.slug),
    desktopPath: sharedProjectPath(project.slug),
    createdBy: project.createdBy,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    archivedAt: project.archivedAt,
    members,
  }
}

export async function handleAdminViking(
  req: Request,
  url: URL,
  db: Db,
  actor: User,
  hub?: EventHub,
  holdOpen?: () => void,
  expectedOrigin?: string | null,
): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/admin/team/viking")) return null

  if (
    url.pathname === "/api/admin/team/viking/status" &&
    req.method === "GET"
  ) {
    return json(await getSharedVikingFullStatus(db))
  }

  if (
    url.pathname === "/api/admin/team/viking/rebuild" &&
    req.method === "POST"
  ) {
    holdOpen?.()
    let job: Promise<void>
    try {
      job = startSharedVikingRebuild(db, hub)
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
              : "cannot start shared memory index rebuild",
        },
        400,
      )
    }
    const settled = await waitForJob(job, adminApplyWaitMs())
    const rebuild = getSharedVikingRebuildStatus()
    const status = await getSharedVikingFullStatus(db)
    if (settled && rebuild.lastError) {
      return json(
        {
          ok: false,
          rebuilding: false,
          error: rebuild.lastError,
          rebuild,
          status,
        },
        502,
      )
    }
    return json({
      ok: true,
      rebuilding: !settled || rebuild.rebuilding,
      rebuild,
      status,
    })
  }

  if (url.pathname === "/api/admin/team/viking/test" && req.method === "POST") {
    holdOpen?.()
    const body = await readJson(req)
    const cfg = getTeamConfig(db).sharedViking
    const rawUrl =
      typeof body.url === "string" && body.url.trim()
        ? body.url.trim()
        : (cfg.externalUrl ?? "")
    let targetUrl = ""
    try {
      targetUrl = rawUrl ? normalizeExternalVikingUrl(rawUrl) : ""
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : "invalid URL" },
        400,
      )
    }
    const authMode =
      body.authMode === "api_key" || body.authMode === "trusted"
        ? body.authMode
        : cfg.externalAuthMode
    const rootKey =
      typeof body.rootKey === "string" && body.rootKey.trim()
        ? body.rootKey.trim()
        : (cfg.externalRootKey ?? "")
    if (!targetUrl || !rootKey) {
      return json(
        { error: "external URL and root API key are required to test" },
        400,
      )
    }
    const result = await testSharedVikingConnection({
      url: targetUrl,
      authMode,
      rootKey,
    })
    return json(
      {
        ...result,
        ...(result.error ? { error: redactSecrets(result.error) } : {}),
      },
      result.ok ? 200 : 502,
    )
  }

  if (
    url.pathname === "/api/admin/team/viking/restore" &&
    req.method === "POST"
  ) {
    const csrfError = csrfErrorForCookieMutation(req, url, expectedOrigin)
    if (csrfError) return json({ error: csrfError }, 403)
    holdOpen?.()
    const body = await readJson(req)
    const backupId = String(body.backupId ?? "").trim()
    if (!backupIdOk(backupId)) {
      return json({ error: "invalid backup id" }, 400)
    }
    const passphrase =
      typeof body.passphrase === "string" && body.passphrase.trim()
        ? body.passphrase.trim()
        : (loadBackupConfig(db).encryptionPassphrase ?? null)
    // Verify the backup actually has a shared Viking archive BEFORE acquiring locks.
    if (!hasSharedVikingInBackup(backupId)) {
      return json(
        { error: "backup does not contain a shared OpenViking volume" },
        404,
      )
    }
    let restored = false
    let stopped = false
    try {
      await withRestoreSource(backupId, async () => {
        await withSharedVikingStopped(async (stop) => {
          // Preflight checksum + decryption + tar validation runs inside
          // restoreSharedVikingVolume BEFORE beforeRestore stops ob-vk-team.
          restored = await restoreSharedVikingVolume(
            backupId,
            passphrase,
            async () => {
              const running = await sharedVikingRunning().catch(() => false)
              if (running) {
                stopped = true
                await stop()
              }
            },
          )
        })
        resetVikingAccountCache()
        invalidateVikingIndexCache("shared")
        if (restored && sharedVikingActive(db)) {
          await ensureManagedSharedViking(db)
        }
      })
    } catch (error) {
      // If we stopped ob-vk-team and extraction subsequently failed, attempt to
      // bring it back up rather than leaving shared memory down.
      if (stopped && sharedVikingActive(db)) {
        await ensureManagedSharedViking(db).catch(() => {})
      }
      if (error instanceof HttpError) {
        return json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          error.status,
        )
      }
      return json(
        { error: error instanceof Error ? error.message : "restore failed" },
        500,
      )
    }
    if (!restored) {
      return json(
        { error: "backup does not contain a shared OpenViking volume" },
        404,
      )
    }
    return json({ ok: true, restored: true })
  }

  if (
    url.pathname === "/api/admin/team/viking/restart" &&
    req.method === "POST"
  ) {
    holdOpen?.()
    if (!sharedVikingActive(db)) {
      return json({ error: "shared OpenViking is not enabled" }, 400)
    }
    const cfg = getTeamConfig(db).sharedViking
    if (cfg.deployment !== "managed") {
      return json(
        { error: "cannot restart an external OpenViking server from open-bot" },
        400,
      )
    }
    try {
      resolveSharedVikingSpec(db)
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
              : "shared OpenViking configuration is incomplete",
        },
        400,
      )
    }
    const job = scheduleSharedVikingJob(db, { hub, restart: true })
    const settled = await waitForJob(job, adminApplyWaitMs())
    const status = await getSharedVikingFullStatus(db)
    if (settled && status.lastError) {
      return json(
        {
          ok: false,
          running: Boolean(status.running),
          applying: false,
          error: status.lastError,
          ...(status.lastErrorCode ? { code: status.lastErrorCode } : {}),
          status,
        },
        502,
      )
    }
    return json({
      ok: true,
      running: Boolean(status.running),
      applying: !settled || status.applying,
      status,
    })
  }

  if (
    url.pathname === "/api/admin/team/viking/import-user" &&
    req.method === "POST"
  ) {
    holdOpen?.()
    const body = await readJson(req)
    const userId = String(body.userId ?? "").trim()
    if (!userId) return json({ error: "userId is required" }, 400)
    try {
      const report = await importPersonalVikingToShared(db, {
        userId,
        includeSkills: body.includeSkills !== false,
        includeResources: Boolean(body.includeResources),
        targetProjectSlug:
          typeof body.targetProjectSlug === "string" &&
          body.targetProjectSlug.trim()
            ? body.targetProjectSlug.trim()
            : null,
      })
      hub?.emit(userId, { type: "catalog.changed" })
      return json(report)
    } catch (error) {
      if (error instanceof HttpError) {
        return json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          error.status,
        )
      }
      return json(
        { error: error instanceof Error ? error.message : "import failed" },
        500,
      )
    }
  }

  if (
    url.pathname === "/api/admin/team/viking/projects" &&
    req.method === "GET"
  ) {
    const cfg = getTeamConfig(db)
    const active = sharedVikingActive(db)
    const running =
      active && cfg.sharedViking.deployment === "managed"
        ? await sharedVikingRunning().catch(() => false)
        : null
    const users = db.listUsers()
    const userMap = new Map(
      users.map((u) => [
        u.id,
        { email: u.email, role: u.role, disabled: u.disabled },
      ]),
    )
    const projects = db
      .listVikingProjects(true)
      .map((project) => projectWithMembers(db, project, userMap))
    return json({
      active,
      deployment: cfg.sharedViking.deployment,
      running,
      projects,
    })
  }

  if (
    url.pathname === "/api/admin/team/viking/projects" &&
    req.method === "POST"
  ) {
    holdOpen?.()
    const body = await readJson(req)
    let parsed: ReturnType<typeof assertProjectInput>
    try {
      parsed = assertProjectInput({
        slug: typeof body.slug === "string" ? body.slug : "",
        name: typeof body.name === "string" ? body.name : "",
        description:
          typeof body.description === "string" ? body.description : "",
        visibility:
          body.visibility === undefined ? "restricted" : body.visibility,
        requireSlug: true,
      })
    } catch (error) {
      if (error instanceof HttpError) {
        return json({ error: error.message, code: error.code }, error.status)
      }
      return json({ error: "invalid project input" }, 400)
    }
    if (!parsed.name) return json({ error: "name is required" }, 400)
    if (db.vikingProjectBySlug(parsed.slug)) {
      return json({ error: `project "${parsed.slug}" already exists` }, 409)
    }
    const now = Date.now()
    const accountId = projectAccountId(parsed.slug)
    const project = db.createVikingProject({
      id: crypto.randomUUID(),
      slug: parsed.slug,
      name: parsed.name,
      description: parsed.description ?? "",
      visibility: parsed.visibility ?? "restricted",
      accountId,
      createdBy: actor.id,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    })
    await ensureSharedProjectVolume(project.slug).catch((error) => {
      console.error(
        `shared project volume init ${project.slug}: ${error instanceof Error ? error.message : error}`,
      )
    })
    let upstreamProvisioned = false
    if (sharedVikingActive(db)) {
      try {
        const upstream = await resolveSharedVikingUpstream(db)
        await ensureUpstreamAccountIdentity(
          upstream,
          accountId,
          vikingEmployeeUserId(actor.id),
          "admin",
        )
        upstreamProvisioned = true
      } catch {
        upstreamProvisioned = false
      }
    }
    const allUsers = db.listUsers()
    scheduleSharedProjectSync(
      db,
      hub,
      allUsers.filter((u) => !u.disabled).map((u) => u.id),
    )
    announceTeamChange(db, hub)
    const userMap = new Map(
      allUsers.map((u) => [
        u.id,
        { email: u.email, role: u.role, disabled: u.disabled },
      ]),
    )
    return json(
      {
        project: projectWithMembers(db, project, userMap),
        upstreamProvisioned,
      },
      201,
    )
  }

  const memberDeleteMatch = url.pathname.match(
    /^\/api\/admin\/team\/viking\/projects\/([^/]+)\/members\/([^/]+)$/,
  )
  if (memberDeleteMatch && req.method === "DELETE") {
    const projectId = decodeURIComponent(memberDeleteMatch[1] ?? "")
    const userId = decodeURIComponent(memberDeleteMatch[2] ?? "")
    const project = db.vikingProjectById(projectId)
    if (!project) return json({ error: "project not found" }, 404)
    const removed = db.removeVikingProjectMember(project.id, userId)
    if (!removed) return json({ error: "member not found" }, 404)
    db.updateVikingProject(project.id, { updatedAt: Date.now() })
    const empId = vikingEmployeeUserId(userId)
    evictVikingAccountUserCache(project.accountId, empId)
    if (sharedVikingActive(db)) {
      const upstream = await resolveSharedVikingUpstream(db).catch(() => null)
      if (upstream && upstream.authMode === "api_key") {
        await removeVikingAccountUser(
          upstream.baseUrl,
          upstream.rootKey,
          project.accountId,
          empId,
        ).catch(() => {})
      }
    }
    hub?.emit(userId, { type: "team.changed" })
    hub?.emit(userId, { type: "catalog.changed" })
    scheduleSharedProjectSync(db, hub, [userId])
    return json({ ok: true })
  }

  const memberMatch = url.pathname.match(
    /^\/api\/admin\/team\/viking\/projects\/([^/]+)\/members$/,
  )
  if (memberMatch && req.method === "PUT") {
    const projectId = decodeURIComponent(memberMatch[1] ?? "")
    const project = db.vikingProjectById(projectId)
    if (!project) return json({ error: "project not found" }, 404)
    const body = await readJson(req)
    const userId = String(body.userId ?? "").trim()
    const targetUser = db.userById(userId)
    if (!targetUser) return json({ error: "user not found" }, 404)
    if (!isProjectRole(body.role)) {
      return json({ error: 'role must be "viewer", "editor", or "admin"' }, 400)
    }
    const previous = db.vikingProjectMember(project.id, targetUser.id)
    const now = Date.now()
    db.setVikingProjectMember({
      projectId: project.id,
      userId: targetUser.id,
      role: body.role,
      addedBy: actor.id,
      addedAt: now,
    })
    const updatedProject =
      db.updateVikingProject(project.id, { updatedAt: now }) ?? project
    const empId = vikingEmployeeUserId(targetUser.id)
    evictVikingAccountUserCache(project.accountId, empId)
    if (previous && previous.role !== body.role && sharedVikingActive(db)) {
      const upstream = await resolveSharedVikingUpstream(db).catch(() => null)
      if (upstream && upstream.authMode === "api_key") {
        await removeVikingAccountUser(
          upstream.baseUrl,
          upstream.rootKey,
          project.accountId,
          empId,
        ).catch(() => {})
      }
    }
    hub?.emit(targetUser.id, { type: "team.changed" })
    hub?.emit(targetUser.id, { type: "catalog.changed" })
    scheduleSharedProjectSync(db, hub, [targetUser.id])
    const userMap = new Map(
      db
        .listUsers()
        .map((u) => [
          u.id,
          { email: u.email, role: u.role, disabled: u.disabled },
        ]),
    )
    return json({ project: projectWithMembers(db, updatedProject, userMap) })
  }

  const projectMatch = url.pathname.match(
    /^\/api\/admin\/team\/viking\/projects\/([^/]+)$/,
  )
  if (projectMatch && req.method === "PATCH") {
    const projectId = decodeURIComponent(projectMatch[1] ?? "")
    const existing = db.vikingProjectById(projectId)
    if (!existing) return json({ error: "project not found" }, 404)
    const body = await readJson(req)
    let parsed: ReturnType<typeof assertProjectInput>
    try {
      parsed = assertProjectInput({
        name: body.name !== undefined ? String(body.name) : undefined,
        description:
          body.description !== undefined ? String(body.description) : undefined,
        visibility: body.visibility,
        requireSlug: false,
      })
    } catch (error) {
      if (error instanceof HttpError) {
        return json({ error: error.message, code: error.code }, error.status)
      }
      return json({ error: "invalid project update" }, 400)
    }
    const now = Date.now()
    const archivedAt =
      typeof body.archived === "boolean"
        ? body.archived
          ? (existing.archivedAt ?? now)
          : null
        : existing.archivedAt
    const updated = db.updateVikingProject(existing.id, {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.description !== undefined
        ? { description: parsed.description }
        : {}),
      ...(parsed.visibility !== undefined
        ? { visibility: parsed.visibility }
        : {}),
      archivedAt,
      updatedAt: now,
    })
    if (!updated) return json({ error: "project not found" }, 404)
    const allUsers = db.listUsers()
    scheduleSharedProjectSync(
      db,
      hub,
      allUsers.filter((u) => !u.disabled).map((u) => u.id),
    )
    announceTeamChange(db, hub)
    const userMap = new Map(
      allUsers.map((u) => [
        u.id,
        { email: u.email, role: u.role, disabled: u.disabled },
      ]),
    )
    return json({ project: projectWithMembers(db, updated, userMap) })
  }

  if (projectMatch && req.method === "DELETE") {
    holdOpen?.()
    const projectId = decodeURIComponent(projectMatch[1] ?? "")
    const existing = db.vikingProjectById(projectId)
    if (!existing) return json({ error: "project not found" }, 404)
    const before = Date.now()
    const affectedDraftUsers =
      typeof db.threadDraftUsersForProject === "function"
        ? db.threadDraftUsersForProject(existing.id, existing.slug)
        : []
    db.deleteVikingProject(existing.id)
    for (const draftUserId of affectedDraftUsers) {
      broadcastUpdatedDraftsSince(db, draftUserId, hub, before)
    }
    let upstreamDeleted = false
    if (sharedVikingActive(db)) {
      try {
        const upstream = await resolveSharedVikingUpstream(db)
        upstreamDeleted = await deleteVikingAccount(
          upstream.baseUrl,
          upstream.rootKey,
          existing.accountId,
        )
        resetVikingAccountCache()
      } catch {
        upstreamDeleted = false
      }
    }
    scheduleSharedProjectSync(
      db,
      hub,
      db
        .listUsers()
        .filter((u) => !u.disabled)
        .map((u) => u.id),
      { destroyVolumeSlug: existing.slug },
    )
    announceTeamChange(db, hub)
    return json({ ok: true, upstreamDeleted })
  }

  return json({ error: "not found" }, 404)
}
