import { apiKeyAuth, getSessionUser, touchApiKey } from "./auth"

export type TrustVerdict = "trustworthy" | "untrustworthy"

export type TrustCounts = {
  trustworthy: number
  untrustworthy: number
}

export type TrustReport = {
  verdict: "untrustworthy"
  reason: string
  author: string
  version: string
  updatedAt: number
}

export type TrustSummary = {
  version: string
  trustworthy: number
  untrustworthy: number
  totalTrustworthy: number
  totalUntrustworthy: number
  viewerVerdict: TrustVerdict | null
  viewerReason: string | null
  viewerIsAuthor?: boolean
  recentReports: TrustReport[]
}

export const TRUST_REASON_MIN = 10
export const TRUST_REASON_MAX = 500
export const TRUST_MUTATION_LIMIT_PER_HOUR = 20
const TRUST_MUTATION_WINDOW_MS = 60 * 60 * 1000
const CATALOG_TRUST_CHUNK_SIZE = 50

export function isPublishableTrustStatus(
  securityStatus: string | null | undefined,
): boolean {
  return securityStatus === "pass" || securityStatus === "unreviewed"
}

export function isPluginAuthor(
  ownerUserId: string | null | undefined,
  reviewRequester: string | null | undefined,
  viewerUserId: string | null | undefined,
): boolean {
  if (!viewerUserId) return false
  if (ownerUserId && ownerUserId === viewerUserId) return true
  if (reviewRequester && reviewRequester === viewerUserId) return true
  return false
}

export function emptyTrustSummary(
  version: string,
  viewerIsAuthor = false,
): TrustSummary {
  return {
    version,
    trustworthy: 0,
    untrustworthy: 0,
    totalTrustworthy: 0,
    totalUntrustworthy: 0,
    viewerVerdict: null,
    viewerReason: null,
    viewerIsAuthor,
    recentReports: [],
  }
}

export function normalizeTrustReason(
  verdict: TrustVerdict,
  raw: unknown,
): { ok: true; reason: string | null } | { ok: false; error: string } {
  const cleaned =
    typeof raw === "string"
      ? raw
          .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
          .replace(/\s+/g, " ")
          .trim()
      : ""
  if (verdict === "untrustworthy") {
    if (cleaned.length < TRUST_REASON_MIN) {
      return {
        ok: false,
        error: `Please provide a brief reason (${TRUST_REASON_MIN}-${TRUST_REASON_MAX} characters) when marking a plugin as not trustworthy.`,
      }
    }
    if (cleaned.length > TRUST_REASON_MAX) {
      return {
        ok: false,
        error: `Reason must be at most ${TRUST_REASON_MAX} characters.`,
      }
    }
    return { ok: true, reason: cleaned }
  }
  if (!cleaned) return { ok: true, reason: null }
  if (cleaned.length > TRUST_REASON_MAX) {
    return {
      ok: false,
      error: `Reason must be at most ${TRUST_REASON_MAX} characters.`,
    }
  }
  return { ok: true, reason: cleaned }
}

export function isSameOriginMutation(request: Request): boolean {
  const expected = new URL(request.url).origin
  const origin = request.headers.get("origin")
  if (origin) return origin === expected
  const referer = request.headers.get("referer")
  if (referer) {
    try {
      return new URL(referer).origin === expected
    } catch {
      return false
    }
  }
  return false
}

// Authenticates a real marketplace user account for community trust ratings
// (either personal marketplace API key or browser session cookie with CSRF
// same-origin verification). Shared instance tokens cannot vote.
export async function trustUserAuth(
  db: D1Database,
  request: Request,
  isMutation: boolean,
): Promise<{ userId: string } | { csrfRejected: true } | null> {
  const key = await apiKeyAuth(db, request)
  if (key) {
    void touchApiKey(db, key.keyId).catch(() => undefined)
    return { userId: key.userId }
  }
  const session = await getSessionUser(db, request)
  if (!session) return null
  if (isMutation && !isSameOriginMutation(request)) {
    return { csrfRejected: true }
  }
  return { userId: session.userId }
}

function isMissingTableError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return /no such table:\s*plugin_trust_(?:ratings|events)/i.test(msg)
}

function displayAuthor(name: string | null, email: string | null): string {
  const trimmed = name?.trim()
  if (trimmed) return trimmed
  if (email?.includes("@")) {
    const local = email.split("@")[0]?.trim()
    if (local) return local.slice(0, 24)
  }
  return "open-bot user"
}

// Keep listing approval and release metadata in one read without loading
// the README, manifest or review. The left join preserves the two 404 cases.
export async function trustTarget(
  db: D1Database,
  pluginId: string,
  requested: unknown,
) {
  const version = typeof requested === "string" ? requested.trim() : ""
  return db
    .prepare(
      `SELECT p.owner_user_id, v.version, v.security_status, v.review_requester
         FROM plugins p
         LEFT JOIN plugin_versions v
           ON v.plugin_id = p.id AND v.version = COALESCE(?2, p.latest_version)
        WHERE p.id = ?1 AND p.status = 'approved'`,
    )
    .bind(pluginId, version || null)
    .first<{
      owner_user_id: string | null
      version: string | null
      security_status: string | null
      review_requester: string | null
    }>()
}

export async function getTrustSummary(
  db: D1Database,
  pluginId: string,
  version: string,
  viewerUserId: string | null = null,
  viewerIsAuthor = false,
): Promise<TrustSummary> {
  try {
    // The selected release has its own counts. Only published releases
    // contribute to the all-version totals, even when a review changes.
    const [counts, viewerRow, reportRows] = await Promise.all([
      db
        .prepare(
          `SELECT r.verdict,
                  COUNT(*) FILTER (WHERE r.version = ?2) AS count,
                  COUNT(*) FILTER (WHERE v.security_status IN ('pass', 'unreviewed')) AS total
           FROM plugin_trust_ratings r
           LEFT JOIN plugin_versions v
             ON v.plugin_id = r.plugin_id AND v.version = r.version
           WHERE r.plugin_id = ?1
           GROUP BY r.verdict`,
        )
        .bind(pluginId, version)
        .all<{ verdict: string; count: number; total: number }>(),
      viewerUserId
        ? db
            .prepare(
              `SELECT verdict, reason
               FROM plugin_trust_ratings
               WHERE plugin_id = ?1 AND version = ?2 AND user_id = ?3`,
            )
            .bind(pluginId, version, viewerUserId)
            .first<{ verdict: string; reason: string | null }>()
        : Promise.resolve(null),
      db
        .prepare(
          `SELECT r.reason, r.version, r.updated_at, u.name, u.email
           FROM plugin_trust_ratings r
           JOIN plugin_versions v
             ON v.plugin_id = r.plugin_id AND v.version = r.version
           LEFT JOIN market_users u ON u.id = r.user_id
           WHERE r.plugin_id = ?1
             AND v.security_status IN ('pass', 'unreviewed')
             AND r.verdict = 'untrustworthy'
             AND r.reason IS NOT NULL
             AND TRIM(r.reason) != ''
           ORDER BY CASE WHEN r.version = ?2 THEN 0 ELSE 1 END, r.updated_at DESC
           LIMIT 10`,
        )
        .bind(pluginId, version)
        .all<{
          reason: string
          version: string
          updated_at: number
          name: string | null
          email: string | null
        }>(),
    ])
    const summary = emptyTrustSummary(version, viewerIsAuthor)
    for (const row of counts.results ?? []) {
      if (row.verdict === "trustworthy") {
        summary.trustworthy = row.count
        summary.totalTrustworthy = row.total
      } else if (row.verdict === "untrustworthy") {
        summary.untrustworthy = row.count
        summary.totalUntrustworthy = row.total
      }
    }
    if (
      viewerRow &&
      (viewerRow.verdict === "trustworthy" ||
        viewerRow.verdict === "untrustworthy")
    ) {
      summary.viewerVerdict = viewerRow.verdict
      summary.viewerReason = viewerRow.reason
    }
    summary.recentReports = (reportRows.results ?? []).map((row) => ({
      verdict: "untrustworthy" as const,
      reason: row.reason,
      author: displayAuthor(row.name, row.email),
      version: row.version,
      updatedAt: row.updated_at,
    }))
    return summary
  } catch (error) {
    if (isMissingTableError(error))
      return emptyTrustSummary(version, viewerIsAuthor)
    throw error
  }
}

// Match only the displayed releases via the (plugin_id, version) index
// prefix. Each pair uses two of D1's 100 bind parameters.
export async function getCatalogTrustMap(
  db: D1Database,
  items: { id: string; version: string }[],
): Promise<Map<string, TrustCounts>> {
  const out = new Map<string, TrustCounts>()
  if (items.length === 0) return out
  const versionById = new Map<string, string>()
  for (const item of items) {
    if (!versionById.has(item.id)) versionById.set(item.id, item.version)
  }
  const releases = [...versionById]
  try {
    for (let i = 0; i < releases.length; i += CATALOG_TRUST_CHUNK_SIZE) {
      const batch = releases.slice(i, i + CATALOG_TRUST_CHUNK_SIZE)
      const placeholders = batch.map(() => "(?, ?)").join(", ")
      const rows = await db
        .prepare(
          `WITH requested(plugin_id, version) AS (VALUES ${placeholders})
           SELECT r.plugin_id, r.verdict, COUNT(*) AS count
           FROM requested q JOIN plugin_trust_ratings r
             ON r.plugin_id = q.plugin_id AND r.version = q.version
           GROUP BY r.plugin_id, r.verdict`,
        )
        .bind(...batch.flat())
        .all<{
          plugin_id: string
          verdict: string
          count: number
        }>()
      for (const row of rows.results ?? []) {
        const entry = out.get(row.plugin_id) ?? {
          trustworthy: 0,
          untrustworthy: 0,
        }
        if (row.verdict === "trustworthy")
          entry.trustworthy = Number(row.count) || 0
        else if (row.verdict === "untrustworthy")
          entry.untrustworthy = Number(row.count) || 0
        out.set(row.plugin_id, entry)
      }
    }
  } catch (error) {
    if (!isMissingTableError(error)) throw error
  }
  return out
}

export async function claimTrustMutationQuota(
  db: D1Database,
  userId: string,
  now = Date.now(),
  limit = TRUST_MUTATION_LIMIT_PER_HOUR,
): Promise<
  | { ok: true }
  | { ok: false; limit: number; retryAfterSeconds: number }
> {
  const cutoff = now - TRUST_MUTATION_WINDOW_MS
  try {
    // Single atomic conditional INSERT so concurrent requests cannot race past
    // the sliding-window cap.
    const insert = await db
      .prepare(
        `INSERT INTO plugin_trust_events (user_id, created_at)
         SELECT ?1, ?2
         WHERE (
           SELECT COUNT(*) FROM plugin_trust_events
           WHERE user_id = ?1 AND created_at > ?3
         ) < ?4`,
      )
      .bind(userId, now, cutoff, limit)
      .run()
    if ((insert.meta?.changes ?? 0) === 0) {
      const stats = await db
        .prepare(
          `SELECT MIN(created_at) AS oldest
           FROM plugin_trust_events
           WHERE user_id = ?1 AND created_at > ?2`,
        )
        .bind(userId, cutoff)
        .first<{ oldest: number | null }>()
      const oldest = stats?.oldest ?? now
      const retryAfterMs = Math.max(
        1000,
        oldest + TRUST_MUTATION_WINDOW_MS - now,
      )
      return {
        ok: false,
        limit,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      }
    }
    // Opportunistic prune of expired rate-limit events for this user.
    void db
      .prepare(
        `DELETE FROM plugin_trust_events WHERE user_id = ?1 AND created_at <= ?2`,
      )
      .bind(userId, cutoff)
      .run()
      .catch(() => undefined)
    return { ok: true }
  } catch (error) {
    if (isMissingTableError(error)) return { ok: true }
    throw error
  }
}

export async function clearVersionTrustRatings(
  db: D1Database,
  pluginId: string,
  version: string,
): Promise<void> {
  try {
    await db
      .prepare(
        `DELETE FROM plugin_trust_ratings
         WHERE plugin_id = ?1 AND version = ?2`,
      )
      .bind(pluginId, version)
      .run()
  } catch (error) {
    if (!isMissingTableError(error)) throw error
  }
}

export async function upsertTrustRating(
  db: D1Database,
  input: {
    pluginId: string
    version: string
    userId: string
    verdict: TrustVerdict
    reason: string | null
    now?: number
  },
): Promise<
  | { ok: true; changed: boolean }
  | { ok: false; code: "migration_missing"; error: string }
> {
  const now = input.now ?? Date.now()
  try {
    const existing = await db
      .prepare(
        `SELECT verdict, reason
         FROM plugin_trust_ratings
         WHERE plugin_id = ?1 AND version = ?2 AND user_id = ?3`,
      )
      .bind(input.pluginId, input.version, input.userId)
      .first<{ verdict: string; reason: string | null }>()
    const changed =
      !existing ||
      existing.verdict !== input.verdict ||
      (existing.reason ?? null) !== (input.reason ?? null)
    if (!changed) return { ok: true, changed: false }
    await db
      .prepare(
        `INSERT INTO plugin_trust_ratings (plugin_id, version, user_id, verdict, reason, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT (plugin_id, version, user_id) DO UPDATE SET
           verdict = excluded.verdict,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      )
      .bind(
        input.pluginId,
        input.version,
        input.userId,
        input.verdict,
        input.reason,
        now,
      )
      .run()
    return { ok: true, changed: true }
  } catch (error) {
    if (isMissingTableError(error)) {
      return {
        ok: false,
        code: "migration_missing",
        error:
          "marketplace schema is missing plugin_trust_ratings — run D1 migrations before deploying",
      }
    }
    throw error
  }
}

export async function deleteTrustRating(
  db: D1Database,
  pluginId: string,
  version: string,
  userId: string,
): Promise<
  | { ok: true; deleted: boolean }
  | { ok: false; code: "migration_missing"; error: string }
> {
  try {
    const result = await db
      .prepare(
        `DELETE FROM plugin_trust_ratings
         WHERE plugin_id = ?1 AND version = ?2 AND user_id = ?3`,
      )
      .bind(pluginId, version, userId)
      .run()
    const deleted = (result.meta?.changes ?? 0) > 0
    return { ok: true, deleted }
  } catch (error) {
    if (isMissingTableError(error)) {
      return {
        ok: false,
        code: "migration_missing",
        error:
          "marketplace schema is missing plugin_trust_ratings — run D1 migrations before deploying",
      }
    }
    throw error
  }
}
