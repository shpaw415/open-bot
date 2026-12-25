import {
  isDevVersion,
  type ManifestIssue,
  type PluginManifest,
  type PluginStackManifest,
  validatePluginStackAgainstManifests,
  validatePluginStackManifest,
} from "@open-bot/plugin-kit"
import {
  blockedRelease,
  type PluginRow,
  type VersionRow,
} from "./db"
import { getUserDisplayName, isPlaceholderAuthor } from "./publish-author"
import { publishOwnerAllowed } from "./review-state"

export type StackRow = {
  id: string
  name: string
  description: string
  author: string
  owner_user_id: string | null
  category: string
  tags: string
  icon: string | null
  latest_version: string
  plugin_count: number
  has_tour: number
  has_paid: number
  has_unreviewed: number
  status: string
  downloads: number
  created_at: number
  updated_at: number
}

export type StackVersionRow = {
  stack_id: string
  version: string
  manifest: string
  notes: string | null
  created_at: number
}

export type MarketStack = {
  id: string
  name: string
  version: string
  description: string
  author: string
  category: string
  tags: string[]
  icon: string | null
  pluginCount: number
  hasTour: boolean
  hasPaid: boolean
  hasUnreviewed: boolean
  downloads: number
  status: string
  createdAt: number
  updatedAt: number
}

export type MarketStackMember = {
  pluginId: string
  pinnedVersion: string | null
  resolvedVersion: string | null
  optional: boolean
  role: string | null
  available: boolean
  name: string | null
  description: string | null
  category: string | null
  status: string | null
  securityStatus: string | null
  priceCents: number | null
}

export type MarketStackDetail = {
  stack: MarketStack
  manifest: PluginStackManifest
  members: MarketStackMember[]
  versions: { version: string; createdAt: number; notes: string | null }[]
}

export type StackCatalogQuery = {
  q?: string
  category?: string
  pluginId?: string
  hasTour?: boolean
  sort?: "popular" | "new" | "name"
  limit?: number
  offset?: number
}

export function safeDecodeParam(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

export async function stacksSchemaSelfCheck(
  db: D1Database,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await db
      .prepare("SELECT id, plugin_count, has_tour FROM plugin_stacks LIMIT 1")
      .bind()
      .first()
    await db
      .prepare("SELECT stack_id, version FROM plugin_stack_versions LIMIT 1")
      .bind()
      .first()
    await db
      .prepare("SELECT stack_id, plugin_id FROM plugin_stack_members LIMIT 1")
      .bind()
      .first()
    return { ok: true }
  } catch {
    return {
      ok: false,
      error: "plugin_stacks schema missing — apply marketplace migration 0015_plugin_stacks.sql",
    }
  }
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function stackFromRow(row: StackRow): MarketStack {
  return {
    id: row.id,
    name: row.name,
    version: row.latest_version,
    description: row.description,
    author: row.author,
    category: row.category,
    tags: parseJson<string[]>(row.tags, []),
    icon: row.icon ?? null,
    pluginCount: row.plugin_count,
    hasTour: Boolean(row.has_tour),
    hasPaid: Boolean(row.has_paid),
    hasUnreviewed: Boolean(row.has_unreviewed),
    downloads: row.downloads,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function getStackRow(
  db: D1Database,
  id: string,
): Promise<StackRow | null> {
  const row = await db
    .prepare("SELECT * FROM plugin_stacks WHERE id = ?1")
    .bind(id)
    .first<StackRow>()
  return row ?? null
}

type MemberListing = Pick<
  PluginRow,
  "id" | "name" | "description" | "category" | "status" |
  "latest_version" | "security_status" | "price_cents"
>
type MemberRelease = Pick<
  VersionRow,
  "plugin_id" | "version" | "manifest" | "security_status" | "price_cents"
>

// Stack manifests have at most 20 distinct plugin IDs. Read only the selected
// releases, keeping the same live checks on publish and on every detail read.
async function resolveMembers(db: D1Database, refs: PluginStackManifest["plugins"]) {
  const listings = new Map<string, MemberListing>()
  const releases = new Map<string, MemberRelease>()
  if (!refs.length) return { listings, releases }

  const rows = await db
    .prepare(
      `SELECT id, name, description, category, status, latest_version, security_status, price_cents
       FROM plugins WHERE id IN (${refs.map(() => "?").join(",")})`,
    )
    .bind(...refs.map((ref) => ref.pluginId))
    .all<MemberListing>()
  for (const row of rows.results) listings.set(row.id, row)

  const selected = new Map<string, string>()
  const fallback: string[] = []
  for (const ref of refs) {
    const row = listings.get(ref.pluginId)
    if (!row) continue
    if (!ref.version && isDevVersion(row.latest_version)) fallback.push(row.id)
    else selected.set(row.id, ref.version ?? row.latest_version)
  }
  if (fallback.length) {
    // Preserve the first stable candidate rule. A blocked candidate must
    // remain unavailable, never silently fall through to another release.
    const candidates = await db
      .prepare(
        `SELECT plugin_id, version FROM plugin_versions
         WHERE plugin_id IN (${fallback.map(() => "?").join(",")})
         ORDER BY plugin_id, version`,
      )
      .bind(...fallback)
      .all<Pick<MemberRelease, "plugin_id" | "version">>()
    for (const { plugin_id, version } of candidates.results) {
      if (!selected.has(plugin_id) && !isDevVersion(version))
        selected.set(plugin_id, version)
    }
  }
  if (selected.size) {
    const pairs = [...selected]
    const versions = await db
      .prepare(
        `WITH requested(id, pin) AS (VALUES ${pairs.map(() => "(?, ?)").join(",")})
         SELECT v.plugin_id, v.version, v.manifest, v.security_status, v.price_cents
         FROM requested r JOIN plugin_versions v
         ON v.plugin_id = r.id AND v.version = r.pin`,
      )
      .bind(...pairs.flat())
      .all<MemberRelease>()
    for (const version of versions.results) {
      if (!blockedRelease(version)) releases.set(version.plugin_id, version)
    }
  }
  return { listings, releases }
}

export type PublishStackResult =
  | { ok: true; detail: MarketStackDetail }
  | { ok: false; status: number; code?: string; error: string; issues?: ManifestIssue[] }

export type PublishPrecheckResult =
  | { ok: true; stack: PluginStackManifest; existing: StackRow | null }
  | { ok: false; status: number; code?: string; error: string; issues?: ManifestIssue[] }

/**
 * Validates manifest structure, ownership, moderation status, and version
 * uniqueness BEFORE charging publish quota or writing to D1.
 */
export async function precheckPublishStack(
  db: D1Database,
  rawManifest: unknown,
  writerUserId: string | null,
): Promise<PublishPrecheckResult> {
  const parsed = validatePluginStackManifest(rawManifest)
  if (!parsed.ok) {
    return {
      ok: false,
      status: 400,
      error: "invalid stack manifest",
      issues: parsed.issues,
    }
  }
  const stack = parsed.stack
  const existing = await getStackRow(db, stack.id)
  if (existing && existing.status === "rejected") {
    return {
      ok: false,
      status: 403,
      code: "stack_rejected",
      error:
        "this stack has been rejected by an administrator and cannot be republished",
    }
  }
  if (
    !publishOwnerAllowed(
      Boolean(existing),
      existing?.owner_user_id,
      writerUserId,
    )
  ) {
    return {
      ok: false,
      status: 403,
      code: "stack_owner",
      error: "not the stack owner",
    }
  }
  if (existing) {
    const dupVersion = await db
      .prepare(
        "SELECT version FROM plugin_stack_versions WHERE stack_id = ?1 AND version = ?2",
      )
      .bind(stack.id, stack.version)
      .first<{ version: string }>()
    if (dupVersion) {
      return {
        ok: false,
        status: 409,
        code: "version_exists",
        error: `version "${stack.version}" of stack "${stack.id}" is already published — bump version to publish an update`,
      }
    }
  }
  return { ok: true, stack, existing }
}

export async function publishStack(
  db: D1Database,
  rawManifest: unknown,
  writerUserId: string | null,
  notes: string | null = null,
): Promise<PublishStackResult> {
  const pre = await precheckPublishStack(db, rawManifest, writerUserId)
  if (!pre.ok) return pre

  let stack: PluginStackManifest = pre.stack
  const existing = pre.existing

  if (isPlaceholderAuthor(stack.author) && writerUserId) {
    const displayName = await getUserDisplayName(db, writerUserId)
    if (displayName) stack = { ...stack, author: displayName }
  }

  // Resolve every member plugin from the Marketplace D1 catalog.
  const memberManifests = new Map<string, PluginManifest>()
  const issues: ManifestIssue[] = []
  let hasPaid = false
  let hasUnreviewed = false

  const { listings, releases } = await resolveMembers(db, stack.plugins)
  for (const [i, ref] of stack.plugins.entries()) {
    const base = `plugins[${i}]`
    const pluginRow = listings.get(ref.pluginId)
    if (!pluginRow || pluginRow.status !== "approved") {
      issues.push({
        path: `${base}.pluginId`,
        message: `plugin "${ref.pluginId}" is not an approved marketplace plugin`,
      })
      continue
    }
    const ver = releases.get(ref.pluginId)
    if (!ver) {
      issues.push({
        path: `${base}.${ref.version ? "version" : "pluginId"}`,
        message: ref.version
          ? `version "${ref.version}" of "${ref.pluginId}" was not found`
          : `plugin "${ref.pluginId}" has no published stable version`,
      })
      continue
    }
    const sec = ver.security_status ?? pluginRow.security_status
    if (sec !== "pass" && sec !== "unreviewed") {
      issues.push({
        path: `${base}.pluginId`,
        message: `plugin "${ref.pluginId}@${ver.version}" has security status "${sec ?? "pending"}" and cannot be included in a stack`,
      })
      continue
    }
    if (sec === "unreviewed") hasUnreviewed = true
    const price = ver.price_cents ?? pluginRow.price_cents ?? null
    if (price && price > 0) hasPaid = true
    const manifest = parseJson<PluginManifest | null>(ver.manifest, null)
    if (!manifest) {
      issues.push({
        path: `${base}.pluginId`,
        message: `corrupt stored manifest for "${ref.pluginId}@${ver.version}"`,
      })
      continue
    }
    memberManifests.set(ref.pluginId, manifest)
  }

  if (issues.length > 0) {
    return {
      ok: false,
      status: 400,
      error: "stack references unavailable or unapproved marketplace plugins",
      issues,
    }
  }

  const semantic = validatePluginStackAgainstManifests(stack, memberManifests)
  if (!semantic.ok) {
    return {
      ok: false,
      status: 400,
      error: "stack failed validation against member plugin manifests",
      issues: semantic.issues,
    }
  }

  const now = Date.now()
  const ownerId = existing?.owner_user_id ?? writerUserId ?? null
  const hasTour = (stack.tours?.length ?? 0) > 0 ? 1 : 0
  const cleanNotes = notes ? notes.slice(0, 4000) : null

  const isInstanceWriter = writerUserId === null ? 1 : 0
  // Atomic, race-safe writes:
  // - New stacks use plain INSERT (concurrent claim by another user fails UNIQUE cleanly).
  // - Updates guard status != 'rejected' and strict publishOwnerAllowed ownership in WHERE.
  // - Every subsequent version/member statement in the existing-stack batch is conditioned
  //   on the updated header row so a 0-row UPDATE mutates NOTHING in plugin_stack_versions
  //   or plugin_stack_members.
  const statements: D1PreparedStatement[] = existing
    ? [
        db
          .prepare(
            `UPDATE plugin_stacks SET
               name = ?2,
               description = ?3,
               author = ?4,
               category = ?5,
               tags = ?6,
               icon = ?7,
               latest_version = ?8,
               plugin_count = ?9,
               has_tour = ?10,
               has_paid = ?11,
               has_unreviewed = ?12,
               updated_at = ?13
             WHERE id = ?1
               AND status != 'rejected'
               AND (?15 = 1 OR owner_user_id = ?14)`,
          )
          .bind(
            stack.id,
            stack.name,
            stack.description,
            stack.author,
            stack.category.toLowerCase(),
            JSON.stringify(stack.tags),
            stack.icon ?? null,
            stack.version,
            stack.plugins.length,
            hasTour,
            hasPaid ? 1 : 0,
            hasUnreviewed ? 1 : 0,
            now,
            writerUserId,
            isInstanceWriter,
          ),
        db
          .prepare(
            `INSERT INTO plugin_stack_versions (stack_id, version, manifest, notes, created_at)
             SELECT id, ?2, ?3, ?4, ?5 FROM plugin_stacks
             WHERE id = ?1
               AND status != 'rejected'
               AND latest_version = ?2
               AND updated_at = ?5
               AND (?7 = 1 OR owner_user_id = ?6)`,
          )
          .bind(
            stack.id,
            stack.version,
            JSON.stringify(stack),
            cleanNotes,
            now,
            writerUserId,
            isInstanceWriter,
          ),
        db
          .prepare(
            `DELETE FROM plugin_stack_members
             WHERE stack_id = ?1
               AND EXISTS (
                 SELECT 1 FROM plugin_stacks
                 WHERE id = ?1
                   AND status != 'rejected'
                   AND latest_version = ?2
                   AND updated_at = ?3
                   AND (?5 = 1 OR owner_user_id = ?4)
               )`,
          )
          .bind(stack.id, stack.version, now, writerUserId, isInstanceWriter),
        ...stack.plugins.map((p) =>
          db
            .prepare(
              `INSERT INTO plugin_stack_members (stack_id, plugin_id, pinned_version, optional)
               SELECT id, ?2, ?3, ?4 FROM plugin_stacks
               WHERE id = ?1
                 AND status != 'rejected'
                 AND latest_version = ?5
                 AND updated_at = ?6
                 AND (?8 = 1 OR owner_user_id = ?7)`,
            )
            .bind(
              stack.id,
              p.pluginId,
              p.version ?? null,
              p.optional ? 1 : 0,
              stack.version,
              now,
              writerUserId,
              isInstanceWriter,
            ),
        ),
      ]
    : [
        db
          .prepare(
            `INSERT INTO plugin_stacks
             (id, name, description, author, owner_user_id, category, tags, icon,
              latest_version, plugin_count, has_tour, has_paid, has_unreviewed,
              status, downloads, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'approved', 0, ?14, ?14)`,
          )
          .bind(
            stack.id,
            stack.name,
            stack.description,
            stack.author,
            ownerId,
            stack.category.toLowerCase(),
            JSON.stringify(stack.tags),
            stack.icon ?? null,
            stack.version,
            stack.plugins.length,
            hasTour,
            hasPaid ? 1 : 0,
            hasUnreviewed ? 1 : 0,
            now,
          ),
        db
          .prepare(
            `INSERT INTO plugin_stack_versions (stack_id, version, manifest, notes, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)`,
          )
          .bind(stack.id, stack.version, JSON.stringify(stack), cleanNotes, now),
        db
          .prepare("DELETE FROM plugin_stack_members WHERE stack_id = ?1")
          .bind(stack.id),
        ...stack.plugins.map((p) =>
          db
            .prepare(
              `INSERT INTO plugin_stack_members (stack_id, plugin_id, pinned_version, optional)
               VALUES (?1, ?2, ?3, ?4)`,
            )
            .bind(stack.id, p.pluginId, p.version ?? null, p.optional ? 1 : 0),
        ),
      ]

  try {
    const results = await db.batch(statements)
    if (existing) {
      const changes = (results?.[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes
      if (changes === 0) {
        return {
          ok: false,
          status: 403,
          code: "stack_owner",
          error: "stack cannot be updated (rejected or owned by another user)",
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/UNIQUE|constraint/i.test(msg)) {
      return {
        ok: false,
        status: 409,
        code: "version_exists",
        error: `stack "${stack.id}" or version "${stack.version}" already exists`,
      }
    }
    throw err
  }
  const detail = await getStackDetail(db, stack.id, stack.version)
  if (!detail) {
    return { ok: false, status: 500, error: "failed to read published stack" }
  }
  return { ok: true, detail }
}

export async function searchStacks(
  db: D1Database,
  query: StackCatalogQuery = {},
): Promise<{
  stacks: MarketStack[]
  total: number
  facets: { category: string; count: number }[]
}> {
  const limit = Math.min(Math.max(query.limit ?? 30, 1), 100)
  const offset = Math.max(query.offset ?? 0, 0)
  const clauses: string[] = ["s.status = 'approved'"]
  const params: unknown[] = []

  if (query.q && query.q.trim()) {
    const like = `%${query.q.trim().toLowerCase()}%`
    clauses.push(
      "(LOWER(s.id) LIKE ? OR LOWER(s.name) LIKE ? OR LOWER(s.description) LIKE ? OR LOWER(s.tags) LIKE ? OR LOWER(s.author) LIKE ?)",
    )
    params.push(like, like, like, like, like)
  }
  if (query.pluginId && query.pluginId.trim()) {
    clauses.push(
      "EXISTS (SELECT 1 FROM plugin_stack_members m WHERE m.stack_id = s.id AND m.plugin_id = ?)",
    )
    params.push(query.pluginId.trim())
  }
  if (query.hasTour) {
    clauses.push("s.has_tour = 1")
  }

  const facetWhere = clauses.join(" AND ")
  const facetParams = [...params]

  if (query.category && query.category.trim()) {
    clauses.push("LOWER(s.category) = ?")
    params.push(query.category.trim().toLowerCase())
  }
  const where = clauses.join(" AND ")

  const order =
    query.sort === "new"
      ? "s.created_at DESC, s.name COLLATE NOCASE ASC"
      : query.sort === "name"
        ? "s.name COLLATE NOCASE ASC"
        : "s.downloads DESC, s.updated_at DESC, s.name COLLATE NOCASE ASC"

  const listResult = await db
    .prepare(
      `SELECT s.* FROM plugin_stacks s WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
    )
    .bind(...params, limit, offset)
    .all<StackRow>()

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM plugin_stacks s WHERE ${where}`)
    .bind(...params)
    .first<{ total: number }>()

  const facetsResult = await db
    .prepare(
      `SELECT LOWER(s.category) AS category, COUNT(*) AS count
       FROM plugin_stacks s WHERE ${facetWhere}
       GROUP BY LOWER(s.category) ORDER BY count DESC, category ASC`,
    )
    .bind(...facetParams)
    .all<{ category: string; count: number }>()

  return {
    stacks: (listResult.results ?? []).map(stackFromRow),
    total: Number(countRow?.total ?? 0),
    facets: (facetsResult.results ?? []).map((f) => ({
      category: f.category,
      count: Number(f.count),
    })),
  }
}

export async function getStackDetail(
  db: D1Database,
  id: string,
  requestedVersion?: string,
): Promise<MarketStackDetail | null> {
  const row = await getStackRow(db, id)
  if (!row || row.status !== "approved") return null

  const versionsRes = await db
    .prepare(
      "SELECT * FROM plugin_stack_versions WHERE stack_id = ?1 ORDER BY created_at DESC",
    )
    .bind(id)
    .all<StackVersionRow>()
  const versions = versionsRes.results ?? []
  const versionRow = requestedVersion
    ? versions.find((v) => v.version === requestedVersion)
    : versions.find((v) => v.version === row.latest_version) ?? versions[0]
  if (!versionRow) return null

  const manifest = parseJson<PluginStackManifest | null>(versionRow.manifest, null)
  if (!manifest) return null

  const members: MarketStackMember[] = []
  const { listings, releases } = await resolveMembers(db, manifest.plugins)
  for (const ref of manifest.plugins) {
    const pRow = listings.get(ref.pluginId)
    if (!pRow) {
      members.push({
        pluginId: ref.pluginId,
        pinnedVersion: ref.version ?? null,
        resolvedVersion: null,
        optional: Boolean(ref.optional),
        role: ref.role ?? null,
        available: false,
        name: null,
        description: null,
        category: null,
        status: null,
        securityStatus: null,
        priceCents: null,
      })
      continue
    }
    const ver = releases.get(ref.pluginId)
    const sec = ver?.security_status ?? pRow.security_status ?? null
    const available =
      pRow.status === "approved" &&
      Boolean(ver) &&
      (sec === "pass" || sec === "unreviewed")
    members.push({
      pluginId: ref.pluginId,
      pinnedVersion: ref.version ?? null,
      resolvedVersion: ver?.version ?? null,
      optional: Boolean(ref.optional),
      role: ref.role ?? null,
      available,
      name: pRow.name,
      description: pRow.description,
      category: pRow.category,
      status: pRow.status,
      securityStatus: sec,
      priceCents: ver?.price_cents ?? pRow.price_cents ?? null,
    })
  }

  const liveHasPaid = members.some((m) => (m.priceCents ?? 0) > 0)
  const liveHasUnreviewed = members.some(
    (m) => m.securityStatus === "unreviewed",
  )

  return {
    stack: {
      ...stackFromRow(row),
      version: versionRow.version,
      pluginCount: manifest.plugins.length,
      hasTour: (manifest.tours?.length ?? 0) > 0,
      hasPaid: liveHasPaid,
      hasUnreviewed: liveHasUnreviewed,
    },
    manifest,
    members,
    versions: versions.map((v) => ({
      version: v.version,
      createdAt: v.created_at,
      notes: v.notes,
    })),
  }
}

export async function incrementStackDownloads(
  db: D1Database,
  id: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      "UPDATE plugin_stacks SET downloads = downloads + 1 WHERE id = ?1 AND status = 'approved'",
    )
    .bind(id)
    .run()
  const changes = (res as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0
  return changes > 0
}

export async function deleteStack(
  db: D1Database,
  id: string,
  writerUserId: string | null,
  isAdmin = false,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const existing = await getStackRow(db, id)
  if (!existing) return { ok: false, status: 404, error: "stack not found" }
  if (
    !isAdmin &&
    !publishOwnerAllowed(true, existing.owner_user_id, writerUserId)
  ) {
    return { ok: false, status: 403, error: "not the stack owner" }
  }
  await db.batch([
    db.prepare("DELETE FROM plugin_stack_members WHERE stack_id = ?1").bind(id),
    db.prepare("DELETE FROM plugin_stack_versions WHERE stack_id = ?1").bind(id),
    db.prepare("DELETE FROM plugin_stacks WHERE id = ?1").bind(id),
  ])
  return { ok: true }
}
