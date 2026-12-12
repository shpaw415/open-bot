import {
  type VendoredNpmFile,
  verifyVendoredPackage,
  sha256Hex,
  vendoredDeclarationError,
} from "@open-bot/plugin-kit"
import { reviewVendorText, VENDOR_CHUNK } from "./security"
import type { SecurityReviewMessage } from "./review-state"

type Runtime = {
  DB: D1Database
  AI?: Ai
  SECURITY_REVIEW?: Queue<SecurityReviewMessage>
}
type Entry = VendoredNpmFile & {
  review_id: string
  status: "pending" | "approved" | "blocked" | "error"
  reason: string | null
  sha256: string
  published_at: string | null
}
const columns =
  "name,version,path,sha256,review_id,status,reason,reviewed_at,published_at"
export function findVendor(db: D1Database, file: VendoredNpmFile) {
  return db
    .prepare(
      `SELECT ${columns} FROM vendored_allowlist WHERE name=? AND version=? AND path=?`,
    )
    .bind(file.name, file.version, file.path)
    .first<Entry>()
}
export async function vendorList(db: D1Database, params: URLSearchParams) {
  return (
    await db
      .prepare(
        `SELECT ${columns} FROM vendored_allowlist WHERE instr(name,?1)>0 AND (?2='' OR status=?2) AND (?3='' OR name=?3) AND (?4='' OR version=?4) ORDER BY name,version,path LIMIT 100 OFFSET ?5`,
      )
      .bind(
        params.get("q") ?? "",
        params.get("status") ?? "",
        params.get("name") ?? "",
        params.get("version") ?? "",
        Math.max(0, parseInt(params.get("offset") ?? "0", 10) || 0),
      )
      .all<Entry>()
  ).results
}

// Both an explicit request and a review job obtain the actual registry bytes.
// A supplied digest alone can never create an approval.
async function published(file: VendoredNpmFile) {
  let bytes: Uint8Array | undefined
  const proof = await verifyVendoredPackage(
    file,
    [{ path: file.path, sha256: "0".repeat(64) }],
    {
      onPublishedFile: (value) => {
        bytes = value
      },
    },
  )
  const result = proof.files[0]
  if (!result || result.state === "unavailable" || !bytes)
    throw new Error(
      result?.state === "unavailable" ? result.detail : "Missing registry file",
    )
  return { bytes, publishedAt: result.publishedAt }
}

export async function requestVendor(
  env: Runtime,
  file: VendoredNpmFile,
  user: string | null,
  digest?: string,
): Promise<Entry | string> {
  const invalid = vendoredDeclarationError(file)
  if (invalid) return invalid
  const db = env.DB
  const existing = await findVendor(db, file)
  if (existing && digest && existing.sha256 !== digest)
    return "Package digest mismatch"
  if (existing && existing.status !== "error") return existing
  if (!user)
    return "A marketplace account key is required for a new package review"
  const hash = digest ?? sha256Hex((await published(file)).bytes)
  const id = crypto.randomUUID(),
    now = new Date(),
    month = now.toISOString().slice(0, 7)
  // Admission, distinct-version quota and race deduplication in one D1 statement.
  await db
    .prepare(`INSERT INTO vendored_allowlist(name,version,path,sha256,review_id,status,requester,month,created_at)
    SELECT ?1,?2,?3,?4,?5,'pending',?6,?7,?8
    WHERE (EXISTS(SELECT 1 FROM vendored_allowlist WHERE name=?1 AND version=?2 AND path=?3 AND status='error')
    OR (SELECT count(*) FROM vendored_allowlist WHERE name=?1 AND version=?2)<64)
    AND (EXISTS(SELECT 1 FROM vendor_charges WHERE requester=?6 AND month=?7 AND name=?1 AND version=?2)
      OR (SELECT count(*) FROM vendor_charges WHERE requester=?6 AND month=?7) < (SELECT monthly FROM vendored_limits WHERE id=1))
    ON CONFLICT(name,version,path) DO UPDATE SET status='pending', requester=excluded.requester,month=excluded.month,review_id=excluded.review_id, reason=NULL, started_at=NULL,reviewed_at=NULL,created_at=excluded.created_at,reviewed_chars=0
      WHERE status='error' AND sha256=excluded.sha256`)
    .bind(
      file.name,
      file.version,
      file.path,
      hash,
      id,
      user,
      month,
      now.getTime(),
    )
    .run()
  const row = await findVendor(db, file)
  if (!row || row.status==='error' && row.review_id===existing?.review_id) {
    const limit = await db
      .prepare("SELECT monthly FROM vendored_limits WHERE id=?")
      .bind(1)
      .first<{ monthly: number }>()
    const reset = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
    )
    return `Package review limit: ${limit?.monthly} new versions per month (resets ${reset.toISOString()}); maximum 64 paths per version`
  }
  if (row.sha256 !== hash) return "Package digest mismatch"
  if (row.review_id === id) {
    if (env.SECURITY_REVIEW) {
      try {
        await env.SECURITY_REVIEW.send({
          vendorId: id,
          pluginId: "",
          version: file.version,
          enqueuedAt: now.getTime(),
        })
      } catch (error) {
        await db
          .prepare(
            `UPDATE vendored_allowlist SET status='error',reason='Could not enqueue review; request again',reviewed_at=? WHERE review_id=? AND status='pending' AND started_at IS NULL`,
          )
          .bind(Date.now(), id)
          .run()
        throw error
      }
    } else {
      await processVendor(env, id, true)
      return (await findVendor(db, file)) ?? "Package review unavailable"
    }
  }
  return row
}

export async function processVendor(env: Runtime, id: string, final: boolean) {
  const row = await env.DB.prepare(
    `UPDATE vendored_allowlist SET started_at=?1 WHERE review_id=?2 AND status='pending' AND started_at IS NULL RETURNING ${columns},reviewed_chars`,
  )
    .bind(Date.now(), id)
    .first<Entry & { reviewed_chars: number }>()
  if (!row) return
  let status = "approved",
    reason: string | null = null
  let publishedAt: string | null = null
  try {
    const asset = await published(row)
    const bytes = asset.bytes
    publishedAt = asset.publishedAt
    if (sha256Hex(bytes) !== row.sha256 || !bytes.length || !env.AI)
      throw new Error("Package bytes or reviewer unavailable")
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    if (!text || text.includes("\0"))
      throw new Error("Unsupported package file")
    // Each pair of passes may take minutes. One chunk per queue delivery;
    // the cursor advances only after both passes and a fresh digest check.
    const end = env.SECURITY_REVIEW
      ? Math.min(row.reviewed_chars + VENDOR_CHUNK, text.length)
      : text.length
    reason = await reviewVendorText(env.AI, text, row.reviewed_chars, end)
    if (!reason && end < text.length && env.SECURITY_REVIEW) {
      const advanced = await env.DB.prepare(
        `UPDATE vendored_allowlist SET reviewed_chars=?,started_at=NULL WHERE review_id=? AND status='pending' AND reviewed_chars=?`,
      )
        .bind(end, id, row.reviewed_chars)
        .run()
      if (advanced.meta.changes)
        await env.SECURITY_REVIEW.send({
          vendorId: id,
          pluginId: "",
          version: row.version,
          enqueuedAt: Date.now(),
        })
      return
    }
    if (reason) status = "blocked"
  } catch (error) {
    if (!final) {
      await env.DB.prepare(
        `UPDATE vendored_allowlist SET started_at=NULL WHERE review_id=? AND status='pending'`,
      )
        .bind(id)
        .run()
      throw error
    }
    status = "error"
    reason =
      "Package review failed; request a retry. Only nonempty UTF-8 text up to 4 MB is supported."
  }
  await env.DB.prepare(
    `UPDATE vendored_allowlist SET status=?,reason=?,reviewed_at=?,published_at=? WHERE review_id=? AND status='pending'`,
  )
    .bind(status, reason, Date.now(), publishedAt, id)
    .run()
}

// The waiting version itself is the durable subscription. Keep it until the
// consumer claims the restart; a failed send is picked up by the next sweep.
export async function wakeVendorWaiters(env: Runtime) {
  const now = Date.now()
  await env.DB.prepare(
    `UPDATE vendored_allowlist SET status='error',reason='Package review timed out',reviewed_at=?1 WHERE status='pending' AND (started_at<=?2 OR (started_at IS NULL AND created_at<=?3))`,
  )
    .bind(now, now - 1200000, now - 86400000)
    .run()
  if (!env.SECURITY_REVIEW) return
  const rows = await env.DB.prepare(
    `SELECT plugin_id AS pluginId,v.version,review_enqueued_at AS enqueuedAt,v.vendor_wait AS resumeVendor FROM plugin_versions v LEFT JOIN vendored_allowlist a ON a.review_id=v.vendor_wait WHERE vendor_wait IS NOT NULL AND security_status='queued' AND (a.status IS NULL OR a.status!='pending') LIMIT ?`,
  )
    .bind(20)
    .all<SecurityReviewMessage>()
  for (const row of rows.results) await env.SECURITY_REVIEW.send(row)
}
