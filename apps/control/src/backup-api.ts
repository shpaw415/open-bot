import type { Db, User } from "@open-bot/db"
import { DEFAULT_JSON_BODY_MAX, readBoundedJson } from "./body-limit"
import {
  BACKUP_NEXT_RUN_KEY,
  type BackupManifest,
  type BackupRunState,
  backupIdOk,
  backupInFlight,
  backupInUse,
  backupStatus,
  deleteBackup,
  listBackups,
  listRemoteBackups,
  loadBackupConfig,
  parseBackupConfig,
  publicBackupConfig,
  pullRemoteBackup,
  readManifest,
  runState,
  sanitizeBackupLabel,
  saveBackupConfig,
  startBackup,
  testBucket,
  uploadLocalBackup,
} from "./backup"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { verifyPassword } from "./passwords"
import {
  opState,
  startControlDbRestore,
  startFactoryReset,
  startReset,
  startRestore,
  startRestoreBatch,
  startSharedProjectRestore,
} from "./reset"
import {
  type ApprovalAction,
  approvalSummary,
  type ResetApprovals,
} from "./reset-approvals"

export type BackupScope = "agent" | "user" | "admin"

export type BackupApiContext = {
  actor: User
  scope: BackupScope
  sessionCurrent?: () => boolean
  /** Expected browser Origin for cookie-authenticated CSRF checks. */
  origin?: string | null
}

// Per-user sliding-window rate limits (in-memory, bounded).
const USER_BACKUP_WINDOW_MS = 15 * 60 * 1000
const USER_BACKUP_MAX = 3
const PASSWORD_FAIL_WINDOW_MS = 15 * 60 * 1000
const PASSWORD_FAIL_MAX = 5

const userBackupHits = new Map<string, number[]>()
const passwordFailHits = new Map<string, number[]>()

function pruneHits(list: number[], windowMs: number, now: number): number[] {
  const cutoff = now - windowMs
  return list.filter((ts) => ts > cutoff)
}

function checkRateLimit(
  store: Map<string, number[]>,
  key: string,
  max: number,
  windowMs: number,
  record = true,
): boolean {
  const now = Date.now()
  const recent = pruneHits(store.get(key) ?? [], windowMs, now)
  if (recent.length >= max) {
    store.set(key, recent)
    return false
  }
  if (record) {
    recent.push(now)
    store.set(key, recent)
  }
  return true
}

function recordRateHit(
  store: Map<string, number[]>,
  key: string,
  windowMs: number,
) {
  const now = Date.now()
  const recent = pruneHits(store.get(key) ?? [], windowMs, now)
  recent.push(now)
  store.set(key, recent)
}

// Reserve attempts while verification runs. Concurrent requests must not all
// observe the same unused allowance before the first failure is recorded.
const verifying = new Map<string, number>()
async function checkPassword(db: Db, ctx: BackupApiContext, password: string) {
  const { actor } = ctx
  const pending = verifying.get(actor.id) ?? 0
  if (!checkRateLimit(passwordFailHits, actor.id, PASSWORD_FAIL_MAX - pending,
      PASSWORD_FAIL_WINDOW_MS, false))
    return json({ error: "too many failed password attempts; try again later" }, 429)
  verifying.set(actor.id, pending + 1)
  try {
    const valid = await verifyPassword(password, actor.passwordHash)
    const current = db.userById(actor.id)
    if (!current || current.disabled || current.passwordHash !== actor.passwordHash ||
        (ctx.scope === "admin" && current.role !== "admin") ||
        ctx.sessionCurrent?.() === false)
      return json({ error: "account changed" }, 403)
    if (!valid) recordRateHit(passwordFailHits, actor.id, PASSWORD_FAIL_WINDOW_MS)
    return valid
  } finally {
    const left = (verifying.get(actor.id) ?? 1) - 1
    if (left) verifying.set(actor.id, left)
    else verifying.delete(actor.id)
  }
}

export function resetBackupApiRateLimitsForTest() {
  userBackupHits.clear()
  passwordFailHits.clear()
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

async function readJson(req: Request) {
  try {
    return await readBoundedJson(req, DEFAULT_JSON_BODY_MAX)
  } catch (error) {
    if (error instanceof HttpError) throw error
    return {}
  }
}

export function csrfErrorForCookieMutation(
  req: Request,
  url: URL,
  expectedOrigin?: string | null,
): string | null {
  const method = req.method.toUpperCase()
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null
  const fetchSite = req.headers.get("sec-fetch-site")?.toLowerCase()
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return "cross-origin request blocked"
  }
  const targetOrigin = expectedOrigin || url.origin
  const origin = req.headers.get("origin")
  const referer = req.headers.get("referer")
  if (origin) {
    if (origin !== targetOrigin) return "origin mismatch"
  } else if (referer) {
    try {
      if (new URL(referer).origin !== targetOrigin) return "referer mismatch"
    } catch {
      return "invalid referer"
    }
  } else if (fetchSite !== "same-origin") {
    return "missing same-origin header"
  }
  if (method === "POST" || method === "PUT") {
    const ct = req.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase()
    if (ct && ct !== "application/json") {
      return "content-type must be application/json"
    }
  }
  return null
}

function userEntryBytes(entry: BackupManifest["users"][number]): number {
  let total = 0
  for (const v of entry.volumes) total += v.bytes
  for (const p of entry.pluginDbs ?? []) total += p.bytes
  return total
}

function summaryForUser(
  actorId: string,
  scope: BackupScope,
): ReturnType<typeof listBackups> {
  const all = listBackups()
  if (scope === "admin") return all
  return all.flatMap((item) => {
    const users = item.users.filter((u) => u.userId === actorId)
    if (!users.length) return []
    const manifest = readManifest(item.id)
    const entry = manifest?.users.find((u) => u.userId === actorId)
    const isSingleUserOwn =
      !item.hasControlDb && item.users.length === 1 && users.length === 1
    return [
      {
        id: item.id,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
        trigger: item.trigger,
        label: isSingleUserOwn ? item.label : null,
        totalBytes: entry ? userEntryBytes(entry) : 0,
        ...(item.encrypted ? { encrypted: true } : {}),
        hasControlDb: false,
        users,
      },
    ]
  })
}

function ownManifest(
  manifest: BackupManifest,
  actorId: string,
): BackupManifest {
  const users = manifest.users.filter((u) => u.userId === actorId)
  const isSingleUserOwn =
    manifest.controlDb == null &&
    manifest.users.length === 1 &&
    users.length === 1
  const totalBytes = users.reduce((sum, u) => sum + userEntryBytes(u), 0)
  return {
    version: manifest.version,
    id: manifest.id,
    startedAt: manifest.startedAt,
    finishedAt: manifest.finishedAt,
    trigger: manifest.trigger,
    label: isSingleUserOwn ? manifest.label : null,
    ...(manifest.encrypted ? { encrypted: true } : {}),
    controlDb: null,
    users,
    totalBytes,
  }
}

function scopedRun(
  state: BackupRunState,
  actorId: string,
  scope: BackupScope,
): BackupRunState | null {
  if (scope === "admin") return state
  if (!state.userIds.includes(actorId)) return null
  const isSingleUserOwn = !state.includeControlDb && state.userIds.length === 1
  return {
    id: state.id,
    state: state.state,
    error: isSingleUserOwn ? state.error : state.error ? "backup failed" : null,
    manifest: state.manifest ? ownManifest(state.manifest, actorId) : null,
    userIds: [actorId],
    includeControlDb: false,
  }
}

function parseAction(body: Record<string, unknown>): {
  error?: string
  action?: ApprovalAction
} {
  const action = String(body.action ?? "")
  if (action === "reset") return { action: { kind: "reset" } }
  if (action === "restore") {
    const backupId = String(body.backupId ?? "").trim()
    if (!backupId) return { error: "backupId is required" }
    return { action: { kind: "restore", backupId } }
  }
  return { error: "action must be reset or restore" }
}

/**
 * Routes for backups, reset approvals, and reset operations. Returns null
 * when the path is not one of these routes so the caller can fall through.
 */
export async function handleBackupApi(
  req: Request,
  url: URL,
  db: Db,
  hub: EventHub,
  ctx: BackupApiContext,
  approvals: ResetApprovals,
): Promise<Response | null> {
  const { actor, scope } = ctx
  const path = url.pathname
  const method = req.method

  if (actor.disabled) {
    return json({ error: "account disabled" }, 403)
  }

  // Enforce same-origin CSRF checks on all cookie-authenticated mutations.
  if (scope !== "agent") {
    const csrfError = csrfErrorForCookieMutation(req, url, ctx.origin)
    if (csrfError) return json({ error: csrfError }, 403)
  }

  // --- config (admin) ---
  if (path === "/api/backup/config" && method === "GET") {
    if (scope !== "admin") return json({ error: "admin only" }, 403)
    const config = loadBackupConfig(db)
    const nextRaw = db.getSetting(BACKUP_NEXT_RUN_KEY)
    return json({
      config: publicBackupConfig(config),
      nextRunAt:
        config.enabled && config.schedule ? Number(nextRaw) || null : null,
    })
  }
  if (path === "/api/backup/config" && method === "PUT") {
    if (scope !== "admin") return json({ error: "admin only" }, 403)
    const body = await readJson(req)
    const existing = loadBackupConfig(db)
    const parsed = parseBackupConfig(body.config ?? body, existing)
    if (parsed.error || !parsed.value) return json({ error: parsed.error }, 400)
    saveBackupConfig(db, parsed.value)
    const nextRaw = db.getSetting(BACKUP_NEXT_RUN_KEY)
    return json({
      config: publicBackupConfig(parsed.value),
      nextRunAt:
        parsed.value.enabled && parsed.value.schedule
          ? Number(nextRaw) || null
          : null,
    })
  }
  if (path === "/api/backup/config/test" && method === "POST") {
    if (scope !== "admin") return json({ error: "admin only" }, 403)
    const body = await readJson(req)
    const existing = loadBackupConfig(db)
    const parsed = parseBackupConfig({ bucket: body.bucket ?? body }, existing)
    if (parsed.error || !parsed.value?.bucket)
      return json({ error: parsed.error ?? "bucket config missing" }, 400)
    const error = await testBucket(parsed.value.bucket)
    return json({ ok: error === null, error })
  }

  // --- remote bucket listing & pull (admin, two-way DR) ---
  if (path === "/api/backup/remote" && method === "GET") {
    if (scope !== "admin") return json({ error: "admin only" }, 403)
    const config = loadBackupConfig(db)
    if (!config.bucket)
      return json({ error: "no remote bucket configured" }, 400)
    try {
      let unavailable = 0
      const backups = await listRemoteBackups(config.bucket, (count) => {
        unavailable = count
      })
      return json({ backups, ...(unavailable ? { unavailable } : {}) })
    } catch (error) {
      return json(
        {
          error:
            error instanceof Error
              ? error.message
              : "failed to list remote backups",
        },
        502,
      )
    }
  }
  const remotePullMatch = path.match(/^\/api\/backup\/remote\/([^/]+)\/pull$/)
  if (remotePullMatch && method === "POST") {
    if (scope !== "admin") return json({ error: "admin only" }, 403)
    const id = decodeURIComponent(remotePullMatch[1] ?? "")
    if (!backupIdOk(id)) return json({ error: "invalid backup id" }, 400)
    const config = loadBackupConfig(db)
    if (!config.bucket)
      return json({ error: "no remote bucket configured" }, 400)
    try {
      const manifest = await pullRemoteBackup(config.bucket, id)
      return json({ ok: true, manifest })
    } catch (error) {
      return json(
        {
          error:
            error instanceof Error
              ? error.message
              : "failed to pull remote backup",
        },
        502,
      )
    }
  }

  // --- retry upload of a local backup to S3 (admin) ---
  const uploadMatch = path.match(/^\/api\/backup\/([^/]+)\/upload$/)
  if (uploadMatch && method === "POST") {
    if (scope !== "admin") return json({ error: "admin only" }, 403)
    const id = decodeURIComponent(uploadMatch[1] ?? "")
    if (!backupIdOk(id)) return json({ error: "not found" }, 404)
    try {
      const manifest = await uploadLocalBackup(db, id)
      return json({ ok: true, id: manifest.id })
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : "upload failed" },
        502,
      )
    }
  }

  // --- list & detail ---
  if (path === "/api/backup" && method === "GET") {
    const config = loadBackupConfig(db)
    const status = backupStatus(db)
    const nextRaw = db.getSetting(BACKUP_NEXT_RUN_KEY)
    return json({
      status:
        scope === "admin"
          ? status
          : { running: status.running, lastRunAt: null, lastError: null },
      backups: summaryForUser(actor.id, scope),
      config:
        scope === "admin"
          ? publicBackupConfig(config)
          : { enabled: config.enabled },
      ...(scope === "admin"
        ? {
            nextRunAt:
              config.enabled && config.schedule
                ? Number(nextRaw) || null
                : null,
          }
        : {}),
    })
  }
  const rawBackupIdMatch = path.match(/^\/api\/backup\/([^/]+)$/)
  const backupIdMatch =
    rawBackupIdMatch &&
    !["config", "run", "remote"].includes(rawBackupIdMatch[1] ?? "")
      ? rawBackupIdMatch
      : null
  if (backupIdMatch && method === "GET") {
    const id = decodeURIComponent(backupIdMatch[1] ?? "")
    if (!backupIdOk(id)) return json({ error: "not found" }, 404)
    const run = runState(id)
    if (run) {
      const visible = scopedRun(run, actor.id, scope)
      if (!visible) return json({ error: "not found" }, 404)
      return json({ run: visible })
    }
    const manifest = readManifest(id)
    if (!manifest) return json({ error: "not found" }, 404)
    if (
      scope !== "admin" &&
      !manifest.users.some((user) => user.userId === actor.id)
    )
      return json({ error: "not found" }, 404)
    return json({
      manifest: scope === "admin" ? manifest : ownManifest(manifest, actor.id),
    })
  }

  // --- run a backup ---
  if (path === "/api/backup/run" && method === "POST") {
    if (backupInFlight())
      return json({ error: "a backup is already running" }, 409)
    const body = await readJson(req)
    // Re-check after awaiting body to eliminate concurrent 202 race.
    if (backupInFlight())
      return json({ error: "a backup is already running" }, 409)
    if (scope !== "admin") {
      if (
        !checkRateLimit(
          userBackupHits,
          actor.id,
          USER_BACKUP_MAX,
          USER_BACKUP_WINDOW_MS,
          true,
        )
      ) {
        return json(
          { error: "too many backups requested; try again in a few minutes" },
          429,
        )
      }
    }
    const full = scope === "admin" && Boolean(body.full)
    const state = startBackup({
      db,
      trigger: "manual",
      label: sanitizeBackupLabel(body.label),
      userIds: full ? db.desktopUserIds() : [actor.id],
      includeControlDb: full,
    })
    return json({ id: state.id, state: state.state }, 202)
  }

  // --- delete (admin) ---
  if (backupIdMatch && method === "DELETE") {
    if (scope !== "admin") return json({ error: "admin only" }, 403)
    const id = decodeURIComponent(backupIdMatch[1] ?? "")
    if (!backupIdOk(id)) return json({ error: "not found" }, 404)
    if (backupInUse(id))
      return json(
        {
          error:
            "This backup is being restored. Try again after restoration finishes.",
        },
        409,
      )
    if (!deleteBackup(id, db)) return json({ error: "not found" }, 404)
    return json({ ok: true })
  }

  // --- restore ---
  const restoreMatch = path.match(/^\/api\/backup\/([^/]+)\/restore$/)
  if (restoreMatch && method === "POST") {
    if (scope === "agent")
      return json(
        { error: "agents restore through the approval flow (reset-requests)" },
        403,
      )
    const body = await readJson(req)
    const backupId = decodeURIComponent(restoreMatch[1] ?? "")
    if (!backupIdOk(backupId)) return json({ error: "backup not found" }, 404)
    const manifest = readManifest(backupId)
    if (!manifest) return json({ error: "backup not found" }, 404)
    const passphrase =
      typeof body.passphrase === "string" && body.passphrase.trim()
        ? body.passphrase.trim()
        : undefined
    const options = { backup: body.backup !== false, passphrase }
    const opIds: string[] = []
    if (scope === "admin") {
      if (body.controlDb) {
        if (
          !Array.isArray(body.userIds) ||
          body.userIds.length ||
          (typeof body.sharedProjectSlug === "string" &&
            body.sharedProjectSlug.trim())
        )
          return json(
            {
              error:
                "Restore desktops and shared projects separately before the control database. Specify userIds: [] for the database alone.",
            },
            400,
          )
        if (!manifest.controlDb)
          return json({ error: "backup has no control database" }, 400)
        if (String(body.confirm ?? "") !== "RESTORE") {
          return json(
            { error: "type RESTORE to confirm database restore" },
            400,
          )
        }
        const valid = await checkPassword(db, ctx, String(body.password ?? ""))
        if (valid instanceof Response) return valid
        if (!valid) return json({ error: "wrong password" }, 400)
        opIds.push(
          startControlDbRestore(db, hub, actor.id, backupId, { passphrase }).id,
        )
      }
      if (
        typeof body.sharedProjectSlug === "string" &&
        body.sharedProjectSlug.trim()
      ) {
        const slug = body.sharedProjectSlug.trim()
        if (!manifest.sharedProjects?.some((p) => p.slug === slug)) {
          return json({ error: `backup has no shared project '${slug}'` }, 404)
        }
        opIds.push(
          startSharedProjectRestore(db, hub, actor.id, backupId, slug, {
            passphrase,
          }).id,
        )
      }
      const requested = Array.isArray(body.userIds)
        ? (body.userIds as unknown[]).map(String)
        : body.controlDb || body.sharedProjectSlug
          ? []
          : manifest.users.map((user) => user.userId)
      const targets = requested.filter((userId) =>
        manifest.users.some((user) => user.userId === userId),
      )
      opIds.push(
        ...startRestoreBatch(db, hub, targets, backupId, options, actor.id),
      )
    } else {
      if (!manifest.users.some((user) => user.userId === actor.id))
        return json({ error: "backup has no volumes for this user" }, 404)
      opIds.push(startRestore(db, hub, actor.id, backupId, options).id)
    }
    if (opIds.length === 0) return json({ error: "nothing to restore" }, 400)
    return json({ opIds }, 202)
  }

  // --- approval flow (agent creates, dashboard lists/approves/denies) ---
  if (path === "/api/reset-requests" && method === "GET") {
    return json({
      requests: approvals.listPending(actor.id).map(approvalSummary),
    })
  }
  if (path === "/api/reset-requests" && method === "POST") {
    if (scope !== "agent")
      return json({ error: "approval requests are agent-only" }, 403)
    const body = await readJson(req)
    const parsed = parseAction(body)
    if (parsed.error || !parsed.action)
      return json({ error: parsed.error }, 400)
    if (parsed.action.kind === "restore") {
      const manifest = readManifest(parsed.action.backupId)
      if (!manifest || !manifest.users.some((u) => u.userId === actor.id))
        return json({ error: "backup not found for this desktop" }, 404)
    }
    const record = approvals.create(actor.id, parsed.action)
    hub.emit(actor.id, {
      type: "reset.request",
      properties: approvalSummary(record),
    })
    return json(approvalSummary(record), 201)
  }

  const requestMatch = path.match(/^\/api\/reset-requests\/([^/]+)$/)
  if (requestMatch && method === "GET") {
    const record = approvals.get(
      decodeURIComponent(requestMatch[1] ?? ""),
      actor.id,
    )
    if (!record) return json({ error: "not found" }, 404)
    return json(approvalSummary(record))
  }

  const approveMatch = path.match(/^\/api\/reset-requests\/([^/]+)\/approve$/)
  if (approveMatch && method === "POST") {
    if (scope === "agent")
      return json({ error: "agents cannot approve their own requests" }, 403)
    const body = await readJson(req)
    const id = decodeURIComponent(approveMatch[1] ?? "")
    if (!approvals.get(id, actor.id)) return json({ error: "request not found" }, 400)
    const valid = await checkPassword(db, ctx, String(body.password ?? ""))
    if (valid instanceof Response) return valid
    // Re-check ownership, expiry and status after the asynchronous check.
    const outcome = approvals.approve(id, actor.id, valid)
    if (outcome.error || !outcome.record) {
      return json({ error: outcome.error }, 400)
    }
    const action = outcome.record.action
    const options = { backup: body.backup !== false }
    const op =
      action.kind === "restore"
        ? startRestore(db, hub, actor.id, action.backupId, options)
        : startReset(db, hub, actor.id, options)
    const poll = setInterval(() => {
      const state = opState(op.id)
      if (!state) {
        clearInterval(poll)
        return
      }
      if (state.state === "running") return
      clearInterval(poll)
      approvals.setResult(id, {
        state: state.state,
        error: state.error,
        detail: state.detail,
      })
    }, 1000)
    poll.unref?.()
    return json({ ok: true, opId: op.id })
  }

  const denyMatch = path.match(/^\/api\/reset-requests\/([^/]+)\/deny$/)
  if (denyMatch && method === "POST") {
    if (scope === "agent")
      return json({ error: "agents cannot deny their own requests" }, 403)
    const outcome = approvals.deny(
      decodeURIComponent(denyMatch[1] ?? ""),
      actor.id,
    )
    if (outcome.error || !outcome.record)
      return json({ error: outcome.error }, 400)
    return json({ ok: true })
  }

  // --- operation status ---
  const opMatch = path.match(/^\/api\/reset-ops\/([^/]+)$/)
  if (opMatch && method === "GET") {
    const state = opState(decodeURIComponent(opMatch[1] ?? ""))
    if (!state) return json({ error: "not found" }, 404)
    if (scope !== "admin" && state.userId !== actor.id)
      return json({ error: "not found" }, 404)
    return json(state)
  }

  // --- user-initiated desktop reset ---
  if (path === "/api/desktop/reset" && method === "POST") {
    if (scope === "agent")
      return json({ error: "agents reset through the approval flow" }, 403)
    const body = await readJson(req)
    const op = startReset(db, hub, actor.id, {
      backup: body.backup !== false,
    })
    return json({ opId: op.id }, 202)
  }

  // --- control-plane factory reset (admin) ---
  if (path === "/api/factory-reset" && method === "POST") {
    if (scope !== "admin") return json({ error: "admin only" }, 403)
    const body = await readJson(req)
    if (String(body.confirm ?? "") !== "RESET")
      return json({ error: "type RESET to confirm" }, 400)
    const valid = await checkPassword(db, ctx, String(body.password ?? ""))
    if (valid instanceof Response) return valid
    if (!valid) return json({ error: "wrong password" }, 400)
    const op = startFactoryReset(db, hub, actor.id, {
      backup: body.backup !== false,
    })
    return json({ opId: op.id }, 202)
  }

  if (path.startsWith("/api/backup") || path.startsWith("/api/reset-")) {
    throw new HttpError(405, "method not allowed", "method_not_allowed")
  }
  return null
}
