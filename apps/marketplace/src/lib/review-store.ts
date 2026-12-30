import {
  declaresWorker,
  isDevVersion,
  type PluginManifest,
} from "@open-bot/plugin-kit"
import {
  addComment,
  getPluginRow,
  getVersionRow,
  type PluginRow,
  publicationDependencies,
  publicationPinsAvailable,
  type VersionRow,
} from "./db"
import { isPlaceholderAuthor, resolveListingAuthor } from "./publish-author"
import { syncListingPrice } from "./purchases"
import { inlineReadmeImages, stripInlineImages } from "./readme-images"
import {
  emptyReview,
  highestSeverity,
  listingOnEnqueue,
  listingOnVerdict,
  type PluginListing,
  REVIEW_MAX_ATTEMPTS,
  type ReviewRetry,
  type ReviewView,
  reviewPollPath,
  reviewRetryDelaySeconds,
  type SecurityReviewMessage,
} from "./review-state"
import {
  fetchReadme,
  findingsComment,
  isReviewTransientError,
  type PreviousApprovedRelease,
  parseFailureDetail,
  type ReviewRuntime,
  reviewPublish,
  type SecurityFinding,
  type SecurityNote,
  type SecurityReview,
} from "./security"
import { clearVersionTrustRatings } from "./trust"
import { findVendor, requestVendor } from "./vendor-review"

export const DEFAULT_PUBLISH_DAILY_LIMIT = 20
const DAY_MS = 24 * 60 * 60_000
const PUBLISH_EVENT_RETENTION_MS = 48 * 60 * 60_000

type ReviewEnv = ReviewRuntime & {
  DB: D1Database
  DYNAMIC_PAGE_KV?: KVNamespace
  SECURITY_REVIEW?: Queue<SecurityReviewMessage>
  SECURITY_REVIEW_ASYNC?: string
  PUBLISH_DAILY_LIMIT?: string
}

// Atomically checks and records a publish quota event in one conditional D1
// INSERT (preventing both same-version overwrite bypasses and concurrent burst
// TOCTOU races). Instance-token publishes (userId === null) and limit === 0 are
// exempt.
export async function claimPublishQuota(
  db: D1Database,
  userId: string | null,
  pluginId: string,
  version: string,
  limitRaw?: string,
  now = Date.now(),
): Promise<
  { ok: true } | { ok: false; limit: number; retryAfterSeconds: number }
> {
  if (!userId) return { ok: true }
  const parsed = limitRaw ? Number.parseInt(limitRaw, 10) : Number.NaN
  const limit =
    Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_PUBLISH_DAILY_LIMIT
  if (limit === 0) return { ok: true }
  const since = now - DAY_MS
  const inserted = await db
    .prepare(
      `INSERT INTO publish_events (requester, plugin_id, version, created_at)
       SELECT ?1, ?2, ?3, ?4
       WHERE (SELECT COUNT(*) FROM publish_events WHERE requester = ?1 AND created_at >= ?5) < ?6`,
    )
    .bind(userId, pluginId, version, now, since, limit)
    .run()
  if ((inserted.meta.changes ?? 0) > 0) return { ok: true }
  const oldestRow = await db
    .prepare(
      `SELECT MIN(created_at) AS oldest
       FROM publish_events
       WHERE requester = ?1 AND created_at >= ?2`,
    )
    .bind(userId, since)
    .first<{ oldest: number | null }>()
  const retryAfterSeconds = Math.max(
    60,
    Math.ceil(((oldestRow?.oldest ?? now) + DAY_MS - now) / 1000),
  )
  return { ok: false, limit, retryAfterSeconds }
}

export async function prunePublishEvents(
  db: D1Database,
  now = Date.now(),
): Promise<void> {
  await db
    .prepare("DELETE FROM publish_events WHERE created_at < ?1")
    .bind(now - PUBLISH_EVENT_RETENTION_MS)
    .run()
}

async function latestApprovedRelease(
  db: D1Database,
  pluginId: string,
  excludeVersion: string,
): Promise<PreviousApprovedRelease | null> {
  const row = await db
    .prepare(
      `SELECT version, manifest, artifact_key, artifact_sha256
       FROM plugin_versions
       WHERE plugin_id = ?1 AND version != ?2 AND security_status = 'pass'
       ORDER BY analyzed_at DESC, created_at DESC
       LIMIT 1`,
    )
    .bind(pluginId, excludeVersion)
    .first<{
      version: string
      manifest: string
      artifact_key: string | null
      artifact_sha256: string | null
    }>()
  if (!row) return null
  try {
    const manifest = JSON.parse(row.manifest) as PluginManifest
    if (declaresWorker(manifest)) return null
    return {
      version: row.version,
      manifest,
      artifactKey: row.artifact_key,
      artifactSha256: row.artifact_sha256,
    }
  } catch {
    return null
  }
}

function listingFromRow(row: PluginRow): PluginListing {
  return {
    status: row.status,
    latestVersion: row.latest_version,
    securityStatus: row.security_status,
  }
}

// Migration guard: a Pages deploy that lands before the remote D1 migrate
// must answer a diagnosable 503 instead of a raw D1 500 on every write (the
// 0005 outage class). Only a passing probe is cached per isolate — failures
// are never negatively cached so recovery is immediate once migrations land.
let schemaCheckOk = false
export function resetSchemaSelfCheckForTest(): void {
  schemaCheckOk = false
}
export async function schemaSelfCheck(
  DB: D1Database,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (schemaCheckOk) return { ok: true }
  try {
    await DB.prepare(
      "SELECT review_enqueued_at, review_started_at, review_attempt, vendor_wait, review_requester FROM plugin_versions LIMIT 1",
    ).first()
    await DB.prepare(
      "SELECT requester, created_at FROM publish_events LIMIT 1",
    ).first()
    schemaCheckOk = true
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: `marketplace schema is missing columns — run D1 migrations before deploying (hint: bunx wrangler d1 migrations apply open-bot-marketplace --remote) [${error instanceof Error ? error.message : "probe failed"}]`,
    }
  }
}

// The review's stored detail, one JSON array: its findings, and the notes
// kept beside them (tagged `kind: "note"` when written). A note says
// nothing against the plugin — what the review did not read, or why a claim
// was not honoured — so it never reads as a finding.
function parseReviewDetail(raw: string | null): {
  findings: SecurityFinding[]
  notes: SecurityNote[]
} {
  const findings: SecurityFinding[] = []
  const notes: SecurityNote[] = []
  if (!raw) return { findings, notes }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return { findings, notes }
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue
      const record = item as Record<string, unknown>
      if (typeof record.title !== "string" || typeof record.detail !== "string")
        continue
      if (record.kind === "note")
        notes.push({
          title: record.title,
          detail: record.detail,
          path: typeof record.path === "string" ? record.path : null,
        })
      else findings.push(item as SecurityFinding)
    }
  } catch {}
  return { findings, notes }
}

function retryView(
  errorText: string | null,
  status: string,
  nextAttemptAt?: number | null,
): ReviewRetry | null {
  const detail = parseFailureDetail(errorText)
  if (!detail) return null
  const final = status === "error"
  return {
    ...detail,
    final,
    maxAttempts: REVIEW_MAX_ATTEMPTS,
    retryAfterSeconds:
      final || nextAttemptAt == null
        ? null
        : Math.max(0, Math.ceil((nextAttemptAt - Date.now()) / 1000)),
  }
}

export function reviewViewFromRow(row: VersionRow): ReviewView {
  const { findings, notes } = parseReviewDetail(row.security_findings)
  const status = row.security_status
  const phase =
    status === "queued" ||
    status === "running" ||
    status === "pass" ||
    status === "unreviewed" ||
    status === "concern" ||
    status === "error"
      ? status
      : "error"
  return {
    status: phase,
    ...(phase === "queued" && row.vendor_wait && row.security_error
      ? { waitingFor: row.security_error }
      : {}),
    severity:
      phase === "pass" || phase === "unreviewed"
        ? null
        : highestSeverity(findings),
    findings,
    notes,
    issueUrl: row.issue_url,
    artifactKey: row.artifact_key,
    artifactSha256: row.artifact_sha256,
    // A transient failure is only an error once it is terminal; while it is
    // being retried the row stays running and the detail rides `retry`.
    error: phase === "error" ? row.security_error : null,
    retry: retryView(row.security_error, phase, row.review_started_at),
  }
}

export function reviewViewFromResult(review: SecurityReview): ReviewView {
  return {
    status: review.status,
    severity: review.severity,
    findings: review.findings,
    notes: review.notes,
    issueUrl: review.issueUrl,
    artifactKey: review.artifactKey,
    artifactSha256: review.artifactSha256,
    error: review.error,
    retry: retryView(review.error, review.status),
  }
}

function pluginPagePath(id: string) {
  return `/plugins/${encodeURIComponent(id)}`
}

async function bustPluginPage(kv: KVNamespace | undefined, id: string) {
  if (!kv) return
  const path = pluginPagePath(id)
  await kv.delete(path).catch(() => undefined)
  await kv.delete(`props::${path}`).catch(() => undefined)
}

async function upsertQueuedVersion(
  db: D1Database,
  manifest: PluginManifest,
  notes: string | null,
  enqueuedAt: number,
  requester: string | null,
) {
  // Price snapshot from the manifest (null = free listing).
  const priceCents =
    manifest.pricing?.model === "one-time" &&
    typeof manifest.pricing.amount === "number"
      ? manifest.pricing.amount
      : null
  await db
    .prepare(
      `INSERT INTO plugin_versions (plugin_id, version, manifest, notes, price_cents, security_status, security_findings, artifact_key, artifact_sha256, analyzed_at, review_enqueued_at, security_error, issue_url, created_at, review_requester)
       VALUES (?1, ?2, ?3, ?4, ?5, 'queued', '[]', NULL, NULL, NULL, ?6, NULL, NULL, ?7, ?8)
       ON CONFLICT (plugin_id, version) DO UPDATE SET
         manifest = excluded.manifest,
         notes = excluded.notes,
         price_cents = excluded.price_cents,
         security_status = 'queued',
         review_attempt = NULL, review_started_at = NULL,
         vendor_wait=NULL, vendor_artifact=NULL, review_requester=excluded.review_requester,
         security_findings = '[]',
         artifact_key = NULL,
         artifact_sha256 = NULL,
         analyzed_at = NULL,
         review_enqueued_at = excluded.review_enqueued_at,
         security_error = NULL,
         issue_url = NULL`,
    )
    .bind(
      manifest.id,
      manifest.version,
      JSON.stringify(manifest),
      notes,
      priceCents,
      enqueuedAt,
      enqueuedAt,
      requester,
    )
    .run()
  // Invalidate any prior community trust ratings on this exact version so
  // republishing over an existing tag never inherits trust from older code.
  await clearVersionTrustRatings(db, manifest.id, manifest.version)
}

async function writeListing(
  db: D1Database,
  manifest: PluginManifest,
  listing: PluginListing,
  readme: string | null,
  now: number,
  existing: PluginRow | null,
  author: string,
  ownerUserId: string | null = null,
) {
  const tags = JSON.stringify(manifest.tags ?? [])
  const priceCents =
    manifest.pricing?.model === "one-time" &&
    typeof manifest.pricing.amount === "number"
      ? manifest.pricing.amount
      : null
  if (!existing) {
    await db
      .prepare(
        `INSERT INTO plugins (id, name, description, author, repo, category, tags, latest_version, status, security_status, downloads, readme, created_at, updated_at, owner_user_id, price_cents)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?12, ?13, ?14, ?15)`,
      )
      .bind(
        manifest.id,
        manifest.name,
        manifest.description,
        author,
        manifest.repo,
        manifest.category,
        tags,
        listing.latestVersion,
        listing.status,
        listing.securityStatus,
        readme,
        now,
        now,
        ownerUserId,
        priceCents,
      )
      .run()
    return
  }
  await db
    .prepare(
      `UPDATE plugins SET name = ?2, description = ?3, author = ?4, repo = ?5, category = ?6,
       tags = ?7, latest_version = ?8, status = ?9, security_status = ?10, readme = COALESCE(?11, readme), updated_at = ?12
       WHERE id = ?1`,
    )
    .bind(
      manifest.id,
      manifest.name,
      manifest.description,
      author,
      manifest.repo,
      manifest.category,
      tags,
      listing.latestVersion,
      listing.status,
      listing.securityStatus,
      readme,
      now,
    )
    .run()
}

export async function enqueueSecurityReview(
  env: ReviewEnv,
  manifest: PluginManifest,
  readme: string | null,
  notes: string | null,
  ownerUserId: string | null = null,
  requester: string | null = ownerUserId,
): Promise<{
  enqueuedAt: number
  plugin: PluginRow | null
  review: ReviewView
}> {
  if (declaresWorker(manifest))
    throw Error("Marketplace Worker distribution is disabled")
  const db = env.DB
  const enqueuedAt = Date.now()
  const existing = await getPluginRow(db, manifest.id)
  const decision = listingOnEnqueue(
    existing ? listingFromRow(existing) : null,
    manifest.version,
  )
  if (decision.touchListing) {
    await writeListing(
      db,
      manifest,
      decision.listing,
      readme,
      enqueuedAt,
      existing,
      await resolveListingAuthor(
        db,
        manifest,
        requester ?? existing?.owner_user_id ?? null,
      ),
      existing ? null : ownerUserId,
    )
  } else if (existing) {
    await db
      .prepare("UPDATE plugins SET updated_at = ?2 WHERE id = ?1")
      .bind(manifest.id, enqueuedAt)
      .run()
  }
  await upsertQueuedVersion(db, manifest, notes, enqueuedAt, requester)
  await syncListingPrice(db, manifest.id).catch(() => undefined)
  const plugin = await getPluginRow(db, manifest.id)
  return {
    enqueuedAt,
    plugin,
    review: emptyReview("queued"),
  }
}

export async function applySecurityReview(
  env: ReviewEnv,
  manifest: PluginManifest,
  review: SecurityReview,
  enqueuedAt: number,
  readme: string | null,
  attemptId: string | null = null,
): Promise<boolean> {
  const db = env.DB
  // A pre-existing queue row or a late verdict cannot publish Worker bytes.
  const blocked = declaresWorker(manifest)
  if (blocked)
    review = errorReview("Marketplace Worker distribution is disabled")
  // A terminal version is skipped on redelivery. Resolve the display
  // name while the attempt is still retryable. The conditional update
  // below remains the only authority to promote the listing.
  let author = manifest.author
  if (!blocked && isPlaceholderAuthor(author)) {
    const version = await getVersionRow(db, manifest.id, manifest.version)
    if (!version || version.review_enqueued_at !== enqueuedAt) return false
    const requester =
      version.review_requester ??
      (await getPluginRow(db, manifest.id))?.owner_user_id ??
      null
    author = await resolveListingAuthor(db, manifest, requester)
  }
  // A provider can be withdrawn while the consumer is queued or under
  // review. Both inline and queued publication settle through this path.
  let pins: string | null = null
  if (review.status === "pass" || review.status === "unreviewed") {
    const dependencies = await publicationDependencies(db, manifest)
    if (dependencies.error) review = errorReview(dependencies.error)
    else pins = dependencies.pins ?? null
  }
  const now = Date.now()
  const written = await db
    .prepare(
      `UPDATE plugin_versions SET
         security_status = ?3,
         security_findings = ?4,
         artifact_key = ?5,
         artifact_sha256 = ?6,
         analyzed_at = ?7,
         security_error = ?8,
         issue_url = ?9
       WHERE plugin_id = ?1 AND version = ?2 AND review_enqueued_at = ?10
         AND security_status IN ('queued','running') AND review_attempt IS ?11
         AND (?3 = 'error' OR CASE WHEN json_valid(manifest) THEN json_type(manifest,'$.worker') IS NULL ELSE 0 END)
         AND (?12 IS NULL OR ${publicationPinsAvailable})
       RETURNING 1 AS settled`,
    )
    .bind(
      manifest.id,
      manifest.version,
      review.status,
      // The notes ride the same column, tagged: a listing shows them apart
      // from the findings.
      JSON.stringify([
        ...review.findings,
        ...review.notes.map((note) => ({ ...note, kind: "note" })),
      ]),
      review.artifactKey,
      review.artifactSha256,
      now,
      review.error,
      review.issueUrl,
      enqueuedAt,
      attemptId,
      pins,
    )
    .first<{ settled: number }>()
  if (!written && pins) {
    // An error cannot select pins. Retry once with the same attempt fence,
    // which also keeps stale deliveries from changing a newer verdict.
    return applySecurityReview(
      env,
      manifest,
      errorReview(
        "A plugin dependency changed during publication. Check the requested versions and publish again.",
      ),
      enqueuedAt,
      readme,
      attemptId,
    )
  }
  if (!written) return false
  if (blocked) return true

  const plugin = await getPluginRow(db, manifest.id)
  if (!plugin) return true
  const latest = await getVersionRow(db, manifest.id, plugin.latest_version)
  const decision = listingOnVerdict(
    listingFromRow(plugin),
    manifest.version,
    isDevVersion(manifest.version),
    review.status,
    latest?.review_enqueued_at ?? null,
    enqueuedAt,
  )
  if (decision.touchListing) {
    await writeListing(
      db,
      manifest,
      decision.listing,
      readme,
      now,
      plugin,
      author,
    )
    await syncListingPrice(db, manifest.id).catch(() => undefined)
  }
  if (review.status === "concern" && review.findings.length > 0) {
    const body = findingsComment(review.findings)
    const previous = await db
      .prepare(
        "SELECT body FROM plugin_comments WHERE plugin_id = ?1 AND author = 'security-bot' ORDER BY created_at DESC LIMIT 1",
      )
      .bind(manifest.id)
      .first<{ body: string }>()
    if (previous?.body !== body) {
      await addComment(db, manifest.id, "security-bot", "agent", body).catch(
        () => undefined,
      )
    }
  }
  await bustPluginPage(env.DYNAMIC_PAGE_KV, manifest.id)
  return true
}

// Budget from the last delivery, never time spent waiting in the queue.
export const REVIEW_LEASE_MS = 20 * 60_000
export async function expireReviews(
  env: ReviewEnv,
  now = Date.now(),
  pluginId: string | null = null,
) {
  const expired = await env.DB.prepare(`UPDATE plugin_versions
    SET security_status='error', analyzed_at=?1,
        security_error='Review worker stopped before returning a verdict. Publish again to restart the review.'
    WHERE rowid IN (SELECT rowid FROM plugin_versions WHERE security_status='running'
      AND review_started_at <= ?2 AND (?3 IS NULL OR plugin_id=?3)
      ORDER BY review_started_at LIMIT 20) RETURNING plugin_id`)
    .bind(now, now - REVIEW_LEASE_MS, pluginId)
    .all<{ plugin_id: string }>()
  for (const id of new Set(expired.results.map((row) => row.plugin_id))) {
    await bustPluginPage(env.DYNAMIC_PAGE_KV, id)
  }
  return expired.results.length
}

export async function markReviewRunning(
  db: D1Database,
  message: SecurityReviewMessage,
  attemptId: string,
  delivery = 1,
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE plugin_versions SET security_status = 'running', review_started_at = ?4, review_attempt = ?5, vendor_wait=NULL, security_error=NULL
       WHERE plugin_id = ?1 AND version = ?2 AND review_enqueued_at = ?3
         AND security_status IN ('queued', 'running')
         AND (vendor_wait IS ?6 OR (?7>1 AND vendor_wait IS NULL))
         AND (?6 IS NULL OR security_status='queued' OR ?7>1)`,
    )
    .bind(
      message.pluginId,
      message.version,
      message.enqueuedAt,
      Date.now(),
      attemptId,
      message.resumeVendor ?? null,
      delivery,
    )
    .run()
  if ((written.meta.changes ?? 0) === 0) return false
  await db
    .prepare(
      `UPDATE plugins SET security_status = 'running', updated_at = ?3
       WHERE id = ?1 AND latest_version = ?2 AND security_status = 'queued'`,
    )
    .bind(message.pluginId, message.version, Date.now())
    .run()
  return true
}

function errorReview(message: string): SecurityReview {
  return {
    status: "error",
    findings: [],
    notes: [],
    severity: null,
    artifactKey: null,
    artifactSha256: null,
    issueUrl: null,
    error: message.slice(0, 500),
  }
}

// What the consumer records on its last delivery attempt. A transient
// failure becomes the compact JSON of transientDetailText (which pass, stage,
// reason, and attempt) so an author can act on it; any other error keeps its
// message.
export function terminalReviewError(error: unknown, attempt: number): string {
  if (isReviewTransientError(error)) return error.detailText(attempt)
  return error instanceof Error ? error.message : "security review failed"
}

export async function failSecurityReview(
  env: ReviewEnv,
  message: SecurityReviewMessage,
  error: string,
  attemptId?: string,
): Promise<void> {
  const version = await getVersionRow(env.DB, message.pluginId, message.version)
  if (!version || version.review_enqueued_at !== message.enqueuedAt) return
  let manifest: PluginManifest
  try {
    manifest = JSON.parse(version.manifest) as PluginManifest
  } catch {
    return
  }
  // The delivery can fail before it even claims the row. Only take an
  // untouched generation here; never borrow another running attempt's ID.
  const unclaimed =
    version.security_status === "queued" &&
    !version.vendor_wait &&
    !version.review_attempt
  if (version.vendor_wait) return
  const written = await applySecurityReview(
    env,
    { ...manifest, id: message.pluginId, version: message.version },
    errorReview(error),
    message.enqueuedAt,
    null,
    unclaimed ? null : (attemptId ?? version.review_attempt ?? null),
  )
  if (!written) {
    const current = await getVersionRow(
      env.DB,
      message.pluginId,
      message.version,
    )
    if (
      current?.review_enqueued_at === message.enqueuedAt &&
      current.security_status === "queued" &&
      !current.vendor_wait
    )
      throw new Error("Review settlement not confirmed")
  }
}

// A transient failure leaves the version 'running' (the listing stays
// pending) and notes the failed attempt in security_error, so a poll can say
// the review is being retried instead of reporting an opaque stall. Never
// touches a row that already reached a verdict. Start the 20-minute lease at
// the next scheduled delivery, or the expiry sweep (and a poll) would kill
// the review during the 30- and 60-minute waits. A claim resets it to now.
export async function markReviewRetry(
  db: D1Database,
  message: SecurityReviewMessage,
  detailText: string | null,
  attemptId: string | null = null,
  attempt = 1,
): Promise<boolean> {
  const written = await db
    .prepare(
      `UPDATE plugin_versions SET security_error = ?4, review_started_at = ?6
       WHERE plugin_id = ?1 AND version = ?2 AND review_enqueued_at = ?3
         AND security_status IN ('queued', 'running') AND review_attempt IS ?5`,
    )
    .bind(
      message.pluginId,
      message.version,
      message.enqueuedAt,
      detailText,
      attemptId,
      Date.now() + (reviewRetryDelaySeconds(attempt) ?? 0) * 1000,
    )
    .run()
  return written.meta.changes === 1
}

// Without a confirmed extension the consumer must stay inside the original
// lease. Do not expose the provider or database exception in the fallback.
export class ReviewRetryUnconfirmed extends Error {}

// `attempt` is the queue delivery attempt (1-based); the consumer passes
// message.attempts so the recorded detail names the real attempt.
export async function processSecurityReview(
  env: ReviewEnv,
  message: SecurityReviewMessage,
  options: { attempt?: number; attemptId?: string } = {},
): Promise<void> {
  const attemptId = options.attemptId ?? crypto.randomUUID()
  const attempt = options.attempt ?? 1
  try {
    await runReviewAttempt(env, message, attemptId, attempt)
  } catch (error) {
    // A failure outside the model call needs the same lease as a transient
    // one. On the last delivery the consumer writes the terminal result.
    if (attempt < REVIEW_MAX_ATTEMPTS) {
      const detail = isReviewTransientError(error)
        ? error.detailText(attempt)
        : null
      const confirmed = await markReviewRetry(
        env.DB,
        message,
        detail,
        attemptId,
        attempt,
      ).catch(() => false)
      if (!confirmed) {
        throw new ReviewRetryUnconfirmed("Review retry lease not confirmed")
      }
    }
    throw error
  }
}

async function runReviewAttempt(
  env: ReviewEnv,
  message: SecurityReviewMessage,
  attemptId: string,
  attempt: number,
): Promise<void> {
  const version = await getVersionRow(env.DB, message.pluginId, message.version)
  if (!version || version.review_enqueued_at !== message.enqueuedAt) return
  if (
    version.analyzed_at &&
    (version.security_status === "pass" ||
      version.security_status === "unreviewed" ||
      version.security_status === "concern" ||
      version.security_status === "error")
  ) {
    return
  }
  if (!(await markReviewRunning(env.DB, message, attemptId, attempt))) return
  let manifest: PluginManifest
  try {
    manifest = JSON.parse(version.manifest) as PluginManifest
  } catch {
    await failSecurityReview(
      env,
      message,
      "stored manifest is not json",
      attemptId,
    )
    return
  }
  if (declaresWorker(manifest)) {
    await failSecurityReview(
      env,
      message,
      "Marketplace Worker distribution is disabled",
      attemptId,
    )
    return
  }
  const plugin = await getPluginRow(env.DB, manifest.id)
  const tag = `v${manifest.version}`
  // The review prompt reads the raw README (never the base64-inlined listing
  // variant, which would crowd the excerpt window); defer inlining images
  // until after reviewPublish finishes and only if the live listing may update
  // (avoiding outbound fetches on vendor pauses, retries, or rejected updates).
  const rawReadme = await fetchReadme(manifest.repo, tag, env.GITHUB_TOKEN)
  const readme =
    rawReadme ?? (plugin?.readme ? stripInlineImages(plugin.readme) : null)
  const previousReview = await latestApprovedRelease(
    env.DB,
    manifest.id,
    manifest.version,
  )
  let waiting = false
  const review = await reviewPublish(
    {
      ...env,
      expectedArtifact: version.vendor_artifact,
      previousReview,
      cachedVendor: (file) => findVendor(env.DB, file),
      vendorGate: async (file, digest, artifact) => {
        const existing = await findVendor(env.DB, file)
        if (existing?.status === "error" && version.vendor_artifact)
          return existing.reason ?? "Package review failed; publish again"
        const result = await requestVendor(
          env,
          file,
          version.review_requester ?? null,
          digest,
        )
        if (typeof result === "string") return result
        if (result.status === "approved") return null
        if (result.status !== "pending")
          return result.reason ?? "Package review refused"
        const label = `waiting for ${file.name}@${file.version} ${file.path}`
        await env.DB.prepare(
          `UPDATE plugin_versions SET security_status='queued',vendor_wait=?,vendor_artifact=?,security_error=?,review_started_at=NULL WHERE plugin_id=? AND version=? AND review_attempt=? AND security_status='running'`,
        )
          .bind(
            result.review_id,
            artifact,
            label,
            message.pluginId,
            message.version,
            attemptId,
          )
          .run()
        waiting = true
        return label
      },
    },
    manifest,
    readme,
  )
  if (waiting) return
  const mayUpdateListing = !plugin
    ? true
    : listingOnVerdict(
        listingFromRow(plugin),
        manifest.version,
        isDevVersion(manifest.version),
        review.status,
        null,
        message.enqueuedAt,
      ).touchListing
  const displayReadme =
    rawReadme && mayUpdateListing
      ? await inlineReadmeImages(rawReadme, {
          repo: manifest.repo,
          tag,
          githubToken: env.GITHUB_TOKEN,
        })
      : (plugin?.readme ?? null)
  await applySecurityReview(
    env,
    manifest,
    review,
    message.enqueuedAt,
    displayReadme,
    attemptId,
  )
}

// The loopback publish path has no queue behind it. The same single stricter
// retry still runs inside reviewPublish; a transient failure that survives it
// is recorded as terminal right away (attempt 1) — a republish runs the
// review again.
export async function runInlineReview(
  env: ReviewEnv,
  manifest: PluginManifest,
  readme: string | null,
  requester: string | null = null,
): Promise<SecurityReview> {
  const previousReview = await latestApprovedRelease(
    env.DB,
    manifest.id,
    manifest.version,
  ).catch(() => null)
  try {
    return await reviewPublish(
      {
        ...env,
        previousReview,
        cachedVendor: (file) => findVendor(env.DB, file),
        vendorGate: async (file, digest) => {
          const result = await requestVendor(
            { ...env, SECURITY_REVIEW: undefined },
            file,
            requester,
            digest,
          )
          if (typeof result === "string") return result
          return result.status === "approved"
            ? null
            : (result.reason ??
                "Package review pending; publish again after approval")
        },
      },
      manifest,
      readme,
    )
  } catch (error) {
    if (!isReviewTransientError(error)) throw error
    return errorReview(error.detailText(1))
  }
}

export function queuedPublishBody(
  manifest: PluginManifest,
  pluginStatus: string,
  readme: boolean,
  plugin: unknown,
  review: ReviewView,
) {
  return {
    ok: true,
    plugin,
    status: pluginStatus,
    readme,
    security: review,
    review: {
      pluginId: manifest.id,
      version: manifest.version,
      status: review.status,
      poll: reviewPollPath(manifest.id, manifest.version),
    },
  }
}
