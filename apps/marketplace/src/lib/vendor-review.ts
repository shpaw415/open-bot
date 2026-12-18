import {
  VENDORED_MAX_FILE_BYTES,
  type VendoredNpmFile,
  verifyVendoredPackage,
  sha256Hex,
  vendoredDeclarationError,
} from "@open-bot/plugin-kit"
import { DEFAULT_REVIEW_MODEL, reviewVendorText } from "./security"
import type { SecurityReviewMessage } from "./review-state"

type Runtime = {
  DB: D1Database
  AI?: Ai
  SECURITY_REVIEW?: Queue<SecurityReviewMessage>
  REVIEW_MODEL?: string
}

type OsvSeverity = {
  type?: string
  score?: string
}

type OsvAffected = {
  severity?: OsvSeverity[]
  ecosystem_specific?: { severity?: string }
  database_specific?: { severity?: string }
}

type OsvVuln = {
  id?: string
  aliases?: string[]
  summary?: string
  withdrawn?: string
  severity?: OsvSeverity[]
  affected?: OsvAffected[]
  database_specific?: { severity?: string }
}

const BLOCKING_SEVERITIES = new Set(["HIGH", "CRITICAL"])
const OSV_MAX_PAGES = 5

const CVSS_AV: Record<string, number> = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }
const CVSS_AC: Record<string, number> = { L: 0.77, H: 0.44 }
const CVSS_PR_U: Record<string, number> = { N: 0.85, L: 0.62, H: 0.27 }
const CVSS_PR_C: Record<string, number> = { N: 0.85, L: 0.68, H: 0.5 }
const CVSS_UI: Record<string, number> = { N: 0.85, R: 0.62 }
const CVSS_CIA: Record<string, number> = { H: 0.56, L: 0.22, N: 0 }

export function cvssV3BaseScore(vector: string): number | null {
  if (!/^CVSS:3\.[01]\//.test(vector)) return null
  const metrics: Record<string, string> = {}
  for (const part of vector.split("/").slice(1)) {
    const [k, v] = part.split(":")
    if (k && v) metrics[k] = v
  }
  const av = CVSS_AV[metrics.AV ?? ""]
  const ac = CVSS_AC[metrics.AC ?? ""]
  const scopeChanged = metrics.S === "C"
  const scopeValid = metrics.S === "U" || metrics.S === "C"
  const pr = (scopeChanged ? CVSS_PR_C : CVSS_PR_U)[metrics.PR ?? ""]
  const ui = CVSS_UI[metrics.UI ?? ""]
  const c = CVSS_CIA[metrics.C ?? ""]
  const i = CVSS_CIA[metrics.I ?? ""]
  const a = CVSS_CIA[metrics.A ?? ""]
  if (
    av === undefined ||
    ac === undefined ||
    !scopeValid ||
    pr === undefined ||
    ui === undefined ||
    c === undefined ||
    i === undefined ||
    a === undefined
  ) {
    return null
  }
  const iss = 1 - (1 - c) * (1 - i) * (1 - a)
  const impact = scopeChanged
    ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15
    : 6.42 * iss
  if (impact <= 0) return 0
  const exploitability = 8.22 * av * ac * pr * ui
  const raw = scopeChanged
    ? Math.min(1.08 * (impact + exploitability), 10)
    : Math.min(impact + exploitability, 10)
  return Math.ceil(Math.round(raw * 100_000) / 10_000) / 10
}

function hasBlockingCvss(severities?: OsvSeverity[]): boolean {
  for (const sev of severities ?? []) {
    if (typeof sev.score !== "string") continue
    const scoreText = sev.score.trim()
    if (!scoreText) continue
    if (sev.type === "CVSS_V3") {
      const numeric = Number(scoreText)
      const score = Number.isFinite(numeric)
        ? numeric
        : cvssV3BaseScore(scoreText)
      if (score !== null && score >= 7.0) return true
    } else if (sev.type === "CVSS_V4") {
      const numeric = Number(scoreText)
      if (Number.isFinite(numeric) && numeric >= 7.0) return true
      if (/\/(?:VC:H|VI:H|VA:H|SC:H|SI:H|SA:H)\b/.test(scoreText)) return true
    }
  }
  return false
}

function isBlockingOsvVuln(vuln: OsvVuln): boolean {
  if (typeof vuln.withdrawn === "string" && vuln.withdrawn.trim()) return false
  const id = typeof vuln.id === "string" ? vuln.id : ""
  if (id.startsWith("MAL-")) return true
  if (
    Array.isArray(vuln.aliases) &&
    vuln.aliases.some((a) => typeof a === "string" && a.startsWith("MAL-"))
  ) {
    return true
  }
  const checkSev = (val: unknown) =>
    typeof val === "string" && BLOCKING_SEVERITIES.has(val.toUpperCase())
  if (checkSev(vuln.database_specific?.severity)) return true
  if (hasBlockingCvss(vuln.severity)) return true
  for (const aff of vuln.affected ?? []) {
    if (checkSev(aff.ecosystem_specific?.severity)) return true
    if (checkSev(aff.database_specific?.severity)) return true
    if (hasBlockingCvss(aff.severity)) return true
  }
  return false
}

// Checks OpenSSF's OSV advisory database (free, no key) for known malicious
// packages (MAL-* via id or aliases) or high/critical advisories (database,
// ecosystem, or CVSS v3/v4 >= 7.0) on this exact npm version. Handles
// pagination and fails closed (throws) on network, 5xx, or truncated pages.
export async function checkOsvAdvisories(
  name: string,
  version: string,
): Promise<string | null> {
  let pageToken: string | undefined
  for (let page = 0; page < OSV_MAX_PAGES; page++) {
    const body: Record<string, unknown> = {
      version,
      package: { name, ecosystem: "npm" },
    }
    if (pageToken) body.page_token = pageToken
    const response = await fetch("https://api.osv.dev/v1/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`OSV advisory check failed (${response.status})`)
    }
    const data = (await response.json()) as {
      vulns?: OsvVuln[]
      next_page_token?: string
    }
    for (const vuln of data.vulns ?? []) {
      if (isBlockingOsvVuln(vuln)) {
        const id = typeof vuln.id === "string" && vuln.id ? vuln.id : "OSV"
        const summary =
          typeof vuln.summary === "string" && vuln.summary.trim()
            ? `: ${vuln.summary.trim().slice(0, 140)}`
            : ""
        return `Known npm advisory ${id}${summary}`
      }
    }
    if (!data.next_page_token) return null
    pageToken = data.next_page_token
  }
  throw new Error("OSV advisory response exceeded pagination limit")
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

async function fetchAndDecodeVendorText(
  row: Entry,
): Promise<{ text: string; publishedAt: string | null }> {
  const asset = await published(row)
  const bytes = asset.bytes
  if (sha256Hex(bytes) !== row.sha256 || !bytes.length)
    throw new Error("Package bytes unavailable")
  const maxMb = Math.max(1, Math.round(VENDORED_MAX_FILE_BYTES / 1_000_000))
  const unsupportedMessage = `Unsupported package file: only nonempty UTF-8 text up to ${maxMb} MB is supported.`
  let text: string
  try {
    text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(bytes)
  } catch {
    throw new Error(unsupportedMessage)
  }
  if (!text || text.includes("\0")) {
    throw new Error(unsupportedMessage)
  }
  return { text, publishedAt: asset.publishedAt }
}

export async function processVendor(env: Runtime, id: string, final: boolean) {
  const row = await env.DB.prepare(
    `UPDATE vendored_allowlist SET started_at=?1 WHERE review_id=?2 AND status='pending' AND started_at IS NULL RETURNING ${columns}`,
  )
    .bind(Date.now(), id)
    .first<Entry>()
  if (!row) return
  let status = "approved",
    reason: string | null = null
  let publishedAt: string | null = null
  try {
    // 1. Free OSV advisory lookup first — blocks known MAL-* malware or
    // high/critical CVEs before downloading or decoding up to 16 MB of npm bytes.
    reason = await checkOsvAdvisories(row.name, row.version)
    // 2. Fetch + decode in a nested helper (freeing the raw Uint8Array before
    // Workers AI awaits), then run deterministic static security scan ($0) and
    // escalate ONLY flagged slices in one batched security-only LLM call.
    if (!reason) {
      const decoded = await fetchAndDecodeVendorText(row)
      publishedAt = decoded.publishedAt
      const model = env.REVIEW_MODEL?.trim() || DEFAULT_REVIEW_MODEL
      reason = await reviewVendorText(
        env.AI,
        decoded.text,
        0,
        decoded.text.length,
        model,
      )
    }
    if (reason) status = "blocked"
  } catch (error) {
    const detail = error instanceof Error ? error.message : ""
    const terminalUnsupported = detail.startsWith("Unsupported package file")
    if (!final && !terminalUnsupported) {
      await env.DB.prepare(
        `UPDATE vendored_allowlist SET started_at=NULL WHERE review_id=? AND status='pending'`,
      )
        .bind(id)
        .run()
      throw error
    }
    status = "error"
    reason = terminalUnsupported
      ? detail
      : detail
        ? `Package review failed (${detail.slice(0, 180)}); request a retry.`
        : "Package review failed; request a retry."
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
  for (const row of rows.results) {
    try {
      await env.SECURITY_REVIEW.send(row)
    } catch (error) {
      console.error("wakeVendorWaiters send failed", row.pluginId, row.version, error)
    }
  }
}
