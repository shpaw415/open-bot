import type { Db, PendingSkillRow, User } from "@open-bot/db"
import { writeVikingSkillFile } from "./docker"
import type { EventHub } from "./events"
import { HttpError, httpErrorResponse } from "./http-error"
import { seedSkillDescriptions } from "./personas"
import { pluginOwnership, pluginSkillGroups } from "./plugin-ownership"
import {
  assertSkillInput,
  type createVikingSkills,
  danglingSkillRefs,
  type SkillDetail,
  skillFileContent,
  skillNameError,
} from "./viking-skills"

export type VikingSkills = ReturnType<typeof createVikingSkills>
export type VikingSkillsFactory = (options?: {
  wake?: boolean
}) => Promise<VikingSkills>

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

// Serialize upstream writes per user, including renames/deletes, and coalesce
// read-triggered flushes. Reads of the durable row never wait for this queue.
const syncQueues = new WeakMap<Db, Map<string, Promise<unknown>>>()
const flushes = new WeakMap<Db, Map<string, Promise<number>>>()
const deleting = new WeakMap<Db, Set<string>>()
const INDEXING = "Write accepted by OpenViking; awaiting read-back confirmation"
const REJECTED = "OpenViking rejected this revision: "
const RECEIPT_BUDGET_MS = 250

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
  const current = db.pendingSkill(row.userId, row.name)
  return (
    !!current &&
    current.updatedAt === row.updatedAt &&
    current.body === row.body &&
    current.description === row.description &&
    current.previousName === row.previousName
  )
}

async function quickResult<T>(job: Promise<T>): Promise<{ value: T } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      job.then((value) => ({ value })),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), RECEIPT_BUDGET_MS)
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
// DELETE+POST. Keep the local body until the exact upstream revision is proven.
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
        if (currentRevision(db, row))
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
  await mirrorSkill(user.id, detail, row.previousName)
  return db.deletePendingSkillRevision(row)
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
    const skills = await makeClient({ wake: false })
    let synced = 0
    for (const row of rows) {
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
    if (name) {
      const nameError = skillNameError(name)
      if (nameError) return json({ error: nameError }, 400)
    }
    if (name) {
      // Return before creating an upstream client, waking a desktop, or
      // syncing. The durable fallback must work when all of those are down.
      const pendingResponse = (pending: PendingSkillRow) => {
        void flushPendingSkills(db, user, makeClient)
          .then((synced) => {
            if (synced) hub.emit(user.id, { type: "catalog.changed" })
          })
          .catch(() => {})
        return json(
          withDanglingWarning({
            ...pendingDetail(pending),
            pending: true,
            revision: pending.updatedAt,
            syncError: pending.lastError || undefined,
          }),
        )
      }
      const pending = db.pendingSkill(user.id, name)
      if (pending) return pendingResponse(pending)
      try {
        const skills = await makeClient()
        const remote = await skills.get(name)
        // A save may have been accepted while the read was in flight. Its
        // local revision wins over a stale remote body or replacement gap.
        const latest = db.pendingSkill(user.id, name)
        return latest
          ? pendingResponse(latest)
          : json(withDanglingWarning(remote))
      } catch (error) {
        const latest = db.pendingSkill(user.id, name)
        if (latest) return pendingResponse(latest)
        throw error
      }
    }
    const ownership = pluginOwnership(db, user.id)
    const groups = pluginSkillGroups(db, user.id)
    // Seed skills ride along read-only: the persona picker catalogs them,
    // so the Skills tab must list them too — otherwise most picker entries
    // could never be organized into a directory from the UI.
    const catalog = (async () => {
      const skills = await makeClient()
      const [listed, seeds] = await Promise.all([
        skills.list(),
        seedSkillDescriptions(user.id).catch(() => new Map<string, string>()),
      ])
      return { listed, seeds }
    })()
    const fetched = db.pendingSkills(user.id).length
      ? await quickResult(catalog.catch(() => null))
      : { value: await catalog }
    const partial = !fetched?.value
    const { listed, seeds } = fetched?.value ?? {
      listed: [],
      seeds: new Map<string, string>(),
    }
    const pendingRows = db.pendingSkills(user.id)
    const seen = new Set(listed.map((skill) => skill.name))
    // Pending saves list like saved ones (marked pending), overriding a
    // stale upstream copy with the newer authored description (#135).
    const pendingByName = new Map(pendingRows.map((row) => [row.name, row]))
    return json({
      ...(partial
        ? {
            partial: true,
            note: "OpenViking catalog unavailable; showing durable pending skills",
          }
        : {}),
      skills: [
        ...listed.map((skill) => {
          const plugin = ownership.skillByName.get(skill.name)
          const group = groups.get(skill.name) ?? null
          const pending = pendingByName.get(skill.name)
          return {
            ...skill,
            ...(pending
              ? { description: pending.description, pending: true }
              : {}),
            group,
            seed: false,
            plugin: plugin ?? undefined,
          }
        }),
        ...pendingRows
          .filter((row) => !seen.has(row.name))
          .map((row) => ({
            name: row.name,
            description: row.description,
            group: groups.get(row.name) ?? null,
            seed: false,
            pending: true,
          })),
        ...[...seeds.entries()]
          .filter(([seedName]) => !seen.has(seedName))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([seedName, description]) => ({
            name: seedName,
            description,
            group: null,
            seed: true,
          })),
      ],
    })
  }
  if (req.method === "PUT") {
    const body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null
    if (!body) return json({ error: "invalid json" }, 400)
    const input = {
      name: String(body.name ?? "").trim(),
      description: String(body.description ?? "").trim(),
      body: String(body.body ?? ""),
    }
    const previousName = String(body.previousName ?? "").trim()
    assertSkillInput(input)
    if (previousName) {
      const previousError = skillNameError(previousName)
      if (previousError) return json({ error: previousError }, 400)
    }
    const deleteKey = (name: string) => `${user.id}\0${name}`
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
    const pendingRenames = db.pendingSkills(user.id)
    if (
      pendingRenames.some(
        (row) =>
          row.name !== input.name &&
          (row.previousName === input.name ||
            (previousName && row.previousName === previousName)),
      ) ||
      (previousName &&
        previousName !== input.name &&
        db.pendingSkill(user.id, previousName))
    )
      return json(
        {
          error:
            "a pending skill save/rename owns this name; wait for synchronization",
          code: "skill_busy",
        },
        409,
      )
    // A rename carries the directory membership over: the label points at
    // the skill, not the name.
    const carriedDir =
      previousName && previousName !== input.name
        ? (db
            .catalogDirItems(user.id, "skill")
            .find((row) => row.name === previousName)?.dirId ?? null)
        : null
    // Durable acceptance first (#135/#143/#146): park the exact authored
    // body in the control-plane pending store *before* the upstream save.
    // The upstream replace is delete+post, so this closes the window where
    // an update temporarily removed the existing skill, covers a control
    // crash mid-save, and keeps the skill when OpenViking's model quota
    // 429s the write. Success below clears the row.
    const priorPending = db.pendingSkill(user.id, input.name)
    const parkedAt = Math.max(Date.now(), (priorPending?.updatedAt ?? 0) + 1)
    const revision: PendingSkillRow = {
      userId: user.id,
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
    // An open Skills tab never sees agent/CLI writes otherwise — the tab
    // refreshes everything on catalog.changed, not just its directories.
    hub.emit(user.id, { type: "catalog.changed" })
    const uri = `viking://~/skills/${input.name}/SKILL.md`
    const pendingReceipt = () =>
      json({
        ok: true,
        status: "pending",
        pending: true,
        confirmed: false,
        uri,
        revision: revision.updatedAt,
        note: `${input.name} is stored durably in the control plane; ob-skill get already returns the accepted body. OpenViking synchronization continues separately and retries on read, periodically while running, and on wake. Do not retry the save.`,
      })
    let acknowledged = false
    const job = serializeSkills(db, user.id, async () => {
      if (!currentRevision(db, revision)) return pendingReceipt()
      let saved: { confirmed: boolean } | undefined
      try {
        const skills = await makeClient({ wake: false })
        if (!currentRevision(db, revision)) return pendingReceipt()
        saved = await skills.save(input, revision.previousName)
      } catch (error) {
        // Before acknowledgement a hard rejection preserves the old contract.
        // After acknowledgement the accepted body stays readable with the
        // failure attached, never silently disappearing in the background.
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
      // Mirroring is best-effort. Keep the accepted body during the attempt;
      // an interrupted sync can reconcile it later without replacing it.
      await mirrorSkill(user.id, input, revision.previousName)
      if (saved?.confirmed === false) return pendingReceipt()
      if (!db.deletePendingSkillRevision(revision)) return pendingReceipt()
      hub.emit(user.id, { type: "catalog.changed" })
      return json({
        ok: true,
        status: "committed",
        confirmed: true,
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
    const name = String(body.name ?? "").trim()
    const nameError = skillNameError(name)
    if (nameError) return json({ error: nameError }, 400)
    if (
      db
        .pendingSkills(user.id)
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
    const key = `${user.id}\0${name}`
    if (deletes.has(key))
      return json(
        { error: "skill deletion is already in progress", code: "skill_busy" },
        409,
      )
    deletes.add(key)
    try {
      // An explicit delete may wake the desktop, before taking the sync lock:
      // the wake hook itself flushes pending skills under that same lock.
      const skills = await makeClient()
      return await serializeSkills(db, user.id, async () => {
        await skills.remove(name)
        db.deletePendingSkill(user.id, name)
        db.removeCatalogDirItems(user.id, "skill", [name])
        await writeVikingSkillFile(user.id, name, null).catch(() => {})
        hub.emit(user.id, { type: "catalog.changed" })
        return json({ ok: true })
      })
    } finally {
      deletes.delete(key)
    }
  }
  return json({ error: "not found" }, 404)
}

export type { SkillDetail }
