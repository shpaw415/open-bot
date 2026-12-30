import {
  declaresWorker,
  isDevVersion,
  matchesPluginRange,
  type PluginManifest,
} from "@open-bot/plugin-kit"
import {
  getCatalogTrustMap,
  type TrustCounts,
  type TrustSummary,
} from "./trust"

export type PluginRow = {
  id: string
  name: string
  description: string
  author: string
  repo: string
  category: string
  tags: string
  latest_version: string
  status: "pending" | "approved" | "rejected"
  security_status: string | null
  downloads: number
  readme: string | null
  created_at: number
  updated_at: number
  owner_user_id?: string | null
  // Listing price (USD cents) of the current version; null = free.
  price_cents?: number | null
}

export type VersionRow = {
  plugin_id: string
  version: string
  manifest: string
  notes: string | null
  security_status: string | null
  security_findings: string | null
  artifact_key: string | null
  artifact_sha256: string | null
  analyzed_at: number | null
  review_enqueued_at: number | null
  review_attempt?: string | null
  review_requester?: string | null
  vendor_wait?: string | null
  vendor_artifact?: string | null
  review_started_at?: number | null
  security_error: string | null
  issue_url: string | null
  created_at: number
  // Price snapshot (USD cents) from the version manifest; null = free.
  price_cents?: number | null
}

export type CommentRow = {
  id: string
  plugin_id: string
  author: string
  author_kind: string
  body: string
  created_at: number
}

export type SecuritySummary = {
  status: string | null
  findings: SecurityFindingJson[]
  // The notes the review kept beside its findings; never findings.
  notes: SecurityNoteJson[]
  analyzedAt: number | null
}

export type SecurityNoteJson = {
  title: string
  detail: string
  path: string | null
}

export type SecurityFindingJson = {
  title: string
  severity: string
  detail: string
  path: string | null
}

export type MarketPlugin = {
  id: string
  name: string
  version: string
  description: string
  author: string
  repo: string
  category: string
  tags: string[]
  status: PluginRow["status"]
  securityStatus: string | null
  downloads: number
  // Listing price (USD cents); null/undefined = free.
  priceCents: number | null
  trust?: TrustCounts
  createdAt: number
  updatedAt: number
}

export type MarketDetail = {
  plugin: MarketPlugin
  manifest: PluginManifest
  readme: string | null
  security: SecuritySummary
  trust?: TrustSummary
  versions: {
    version: string
    stability: "stable" | "dev"
    createdAt: number
    notes: string | null
    securityStatus: string | null
    artifactSha256: string | null
  }[]
}

export type MarketComment = {
  id: string
  author: string
  authorKind: string
  body: string
  createdAt: number
}

// Listing pages do not use the README or the owner account.
type ListingRow = Omit<PluginRow, "readme" | "owner_user_id">
const listingColumns = `id, name, description, author, repo, category, tags,
  latest_version, status, security_status, downloads, price_cents, created_at, updated_at`

export function pluginFromRow(row: ListingRow): MarketPlugin {
  let tags: string[] = []
  try {
    const parsed = JSON.parse(row.tags)
    if (Array.isArray(parsed))
      tags = parsed.filter((t) => typeof t === "string")
  } catch {
    tags = []
  }
  return {
    id: row.id,
    name: row.name,
    version: row.latest_version,
    description: row.description,
    author: row.author,
    repo: row.repo,
    category: row.category,
    tags,
    status: row.status,
    securityStatus: row.security_status,
    downloads: row.downloads,
    priceCents: typeof row.price_cents === "number" ? row.price_cents : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// The review's stored detail: findings, and notes tagged `kind: "note"`
// beside them.
function parseReviewDetail(raw: string | null): {
  findings: SecurityFindingJson[]
  notes: SecurityNoteJson[]
} {
  const findings: SecurityFindingJson[] = []
  const notes: SecurityNoteJson[] = []
  if (!raw) return { findings, notes }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return { findings, notes }
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue
      const record = item as SecurityFindingJson & { kind?: unknown }
      if (typeof record.title !== "string" || typeof record.detail !== "string")
        continue
      if (record.kind === "note")
        notes.push({
          title: record.title,
          detail: record.detail,
          path: typeof record.path === "string" ? record.path : null,
        })
      else findings.push(record)
    }
  } catch {
    return { findings, notes }
  }
  return { findings, notes }
}

function readManifest(raw: string | null): PluginManifest | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === "object" && !Array.isArray(value)
      ? value
      : null
  } catch {
    return null
  }
}

// Old, imported or in-flight Worker rows can still carry a positive verdict.
// Keep those out of desktop release selection, including pinned versions.
export function blockedRelease(version: Pick<VersionRow, "manifest">) {
  const manifest = readManifest(version.manifest)
  return !manifest || declaresWorker(manifest)
}

export async function blockedListing(db: D1Database, plugin: PluginRow) {
  const version = await getVersionRow(db, plugin.id, plugin.latest_version)
  return !version || blockedRelease(version)
}

// Keep discovery and release history on the same desktop-only filter.
// CASE guards json_type on malformed rows.
const desktopManifest = `CASE WHEN json_valid(pv.manifest)
  THEN json_type(pv.manifest)='object' AND json_type(pv.manifest,'$.worker') IS NULL
  ELSE 0 END`

type DetailRow = Pick<
  VersionRow,
  | "version"
  | "created_at"
  | "notes"
  | "security_status"
  | "artifact_sha256"
  | "security_findings"
  | "analyzed_at"
  | "review_requester"
> & { manifest: string | null }

export async function getPluginDetail(
  db: D1Database,
  row: PluginRow,
  version = row.latest_version,
): Promise<{ detail: MarketDetail; reviewRequester: string | null } | null> {
  // First resolve the exact release by primary key. An unknown pin needs no
  // history. Only the chosen row carries a manifest and review payload. Keep
  // it even for a Worker so callers can return the usual distribution refusal.
  const result = await db
    .prepare(
      `SELECT version, created_at, notes, security_status, artifact_sha256,
              CASE WHEN version = ?2 THEN manifest END AS manifest,
              CASE WHEN version = ?2 THEN security_findings END AS security_findings,
              CASE WHEN version = ?2 THEN analyzed_at END AS analyzed_at,
              CASE WHEN version = ?2 THEN review_requester END AS review_requester
         FROM plugin_versions pv
        WHERE pv.plugin_id = (SELECT plugin_id FROM plugin_versions
                               WHERE plugin_id = ?1 AND version = ?2)
          AND (pv.version = ?2 OR ${desktopManifest})
        ORDER BY created_at DESC, version ASC`,
    )
    .bind(row.id, version)
    .all<DetailRow>()
  const versions = result.results ?? []
  const chosen = versions.find((item) => item.version === version)
  if (!chosen) return null
  const manifest = readManifest(chosen.manifest)
  if (!manifest) return null
  // Trust, authorship and the manifest must refer to the same release.
  // Leave Worker refusals to the callers, including for old imported rows.
  if (
    !declaresWorker(manifest) &&
    (manifest.version !== version ||
      (manifest.id !== undefined && manifest.id !== row.id))
  )
    return null
  const detail: MarketDetail = {
    plugin: pluginFromRow(row),
    manifest,
    readme: row.readme,
    security: {
      status: chosen.security_status,
      ...parseReviewDetail(chosen.security_findings),
      analyzedAt: chosen.analyzed_at,
    },
    versions: versions.map((item) => ({
      version: item.version,
      stability: isDevVersion(item.version) ? "dev" : "stable",
      createdAt: item.created_at,
      notes: item.notes,
      securityStatus: item.security_status,
      artifactSha256: item.artifact_sha256,
    })),
  }
  return { detail, reviewRequester: chosen.review_requester ?? null }
}

// Match the current listing only. A refused update leaves the previous
// desktop release discoverable. Apply before pagination and facet counts.
const desktopListing = `EXISTS (SELECT 1 FROM plugin_versions pv
  WHERE pv.plugin_id=plugins.id AND pv.version=plugins.latest_version
  AND ${desktopManifest})`

// Match the installer: use the review of the exact provider version, not
// the listing's latest review. Old malformed or Worker pins are ineligible.
const passedDependency = `plugins.status = 'approved' AND ${desktopListing}
  AND pv.security_status = 'pass'
  AND CASE WHEN ${desktopManifest} THEN
    json_extract(pv.manifest, '$.id') = pv.plugin_id
    AND json_extract(pv.manifest, '$.version') = pv.version
    AND json_type(pv.manifest, '$.services.exports') IS NULL
  ELSE 0 END`

export async function publicationDependencies(
  db: D1Database,
  manifest: PluginManifest,
) {
  const requested = [
    ...Object.entries(manifest.dependencies ?? {}),
    ...Object.entries(manifest.optionalDependencies ?? {}),
  ]
  if (!requested.length) return { pins: null }
  // One query for both maps, including older versions satisfying a range.
  const { results } = await db
    .prepare(
      `SELECT pv.plugin_id, pv.version FROM plugin_versions pv
       JOIN plugins ON plugins.id = pv.plugin_id
      WHERE pv.plugin_id IN (SELECT value FROM json_each(?1))
        AND ${passedDependency}`,
    )
    .bind(JSON.stringify(requested.map(([id]) => id)))
    .all<{ plugin_id: string; version: string }>()
  const pins: Record<string, string> = {}
  const ranges = new Map(requested)
  for (const row of results) {
    const range = ranges.get(row.plugin_id)
    if (range && matchesPluginRange(row.version, range)) {
      pins[row.plugin_id] = row.version
      ranges.delete(row.plugin_id)
    }
  }
  for (const [id, range] of ranges)
    return {
      error: `No approved marketplace release of ${id} matches ${range}. Publish a compatible stable version that passes review first, or correct the dependency in open-bot.plugin.json.`,
    }
  return { pins: JSON.stringify(pins) }
}

// Check the chosen pins in the verdict write itself. A concurrent withdrawal
// between selection and settlement must never produce a passed consumer.
export const publicationPinsAvailable = `NOT EXISTS (
  SELECT 1 FROM json_each(?12) pin WHERE NOT EXISTS (
    SELECT 1 FROM plugin_versions pv JOIN plugins ON plugins.id = pv.plugin_id
     WHERE pv.plugin_id = pin.key AND pv.version = pin.value AND ${passedDependency}
  )
)`

export async function listAdminPlugins(
  db: D1Database,
): Promise<MarketPlugin[]> {
  const result = await db
    .prepare(
      `SELECT ${listingColumns} FROM plugins ORDER BY downloads DESC, updated_at DESC LIMIT 100`,
    )
    .all<ListingRow>()
  return (result.results ?? []).map(pluginFromRow)
}

// Sorting and price filters are applied in SQL BEFORE the LIMIT so pagination
// and ordering cover the whole catalogue, not just the first page.

export type CatalogSort = "popular" | "name" | "price" | "new"
export type CatalogPrice = "all" | "free" | "paid"

export type CatalogQuery = {
  q?: string
  category?: string
  price?: CatalogPrice
  sort?: CatalogSort
  limit?: number
  offset?: number
  includeAll?: boolean
}

export type CatalogFacet = { category: string; count: number }

export type CatalogResult = {
  plugins: MarketPlugin[]
  total: number
  facets: CatalogFacet[]
}

const CATALOG_SORTS: Record<CatalogSort, string> = {
  popular: "downloads DESC, updated_at DESC, name COLLATE NOCASE ASC",
  name: "name COLLATE NOCASE ASC",
  price: "COALESCE(price_cents, 0) ASC, name COLLATE NOCASE ASC",
  new: "created_at DESC, name COLLATE NOCASE ASC",
}

// Pure SQL builder, exported for tests: the WHERE/ORDER clauses must cover the
// whole table before LIMIT/OFFSET are applied.
export function buildCatalogQuery(opts: CatalogQuery): {
  where: string
  facetWhere: string
  category: string | undefined
  params: (string | number)[]
  facetParams: (string | number)[]
  order: string
  limit: number
  offset: number
} {
  const base: string[] = []
  const baseParams: (string | number)[] = []
  if (!opts.includeAll) {
    base.push("status = 'approved'", desktopListing)
    // Dev-only listings stay out of the public catalogue until a stable
    // version publishes.
    base.push("latest_version GLOB '[0-9]*' AND latest_version NOT LIKE '%-%'")
  }
  const q = opts.q?.trim()
  if (q) {
    base.push(
      "(id LIKE ? OR name LIKE ? OR description LIKE ? OR tags LIKE ? OR author LIKE ?)",
    )
    const like = `%${q}%`
    baseParams.push(like, like, like, like, like)
  }
  const price = opts.price ?? "all"
  if (price === "free") base.push("(price_cents IS NULL OR price_cents <= 0)")
  if (price === "paid")
    base.push("(price_cents IS NOT NULL AND price_cents > 0)")

  const filtered = [...base]
  const filteredParams = [...baseParams]
  const category = opts.category?.trim().toLowerCase()
  if (category) {
    filtered.push("LOWER(category) = ?")
    filteredParams.push(category)
  }

  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 100)))
  const offset = Math.max(0, Math.floor(opts.offset ?? 0))
  const order = CATALOG_SORTS[opts.sort ?? "popular"]
  return {
    where: filtered.length > 0 ? `WHERE ${filtered.join(" AND ")}` : "",
    // Facets ignore the selected category so counts stay stable while
    // narrowing; they DO respect q + price so they reflect the search.
    facetWhere: base.length > 0 ? `WHERE ${base.join(" AND ")}` : "",
    category,
    facetParams: baseParams,
    params: filteredParams,
    order,
    limit,
    offset,
  }
}

export async function searchCatalog(
  db: D1Database,
  opts: CatalogQuery,
): Promise<CatalogResult> {
  const query = buildCatalogQuery(opts)
  const [rows, groups] = await Promise.all([
    db
      .prepare(
        `SELECT ${listingColumns} FROM plugins ${query.where} ORDER BY ${query.order} LIMIT ${query.limit} OFFSET ${query.offset}`,
      )
      .bind(...query.params)
      .all<ListingRow>(),
    db
      .prepare(
        `SELECT category, LOWER(category) AS category_key, COUNT(*) AS count
         FROM plugins ${query.facetWhere} GROUP BY category ORDER BY count DESC, category ASC`,
      )
      .bind(...query.facetParams)
      .all<CatalogFacet & { category_key: string }>(),
  ])
  // Facets already count every eligible listing before pagination. Match
  // their keys with SQLite's LOWER just as the page query does.
  let total = 0
  const facets: CatalogFacet[] = []
  for (const { category, category_key, count } of groups.results ?? []) {
    if (typeof category !== "string" || typeof count !== "number") continue
    facets.push({ category, count })
    if (!query.category || category_key === query.category) total += count
  }
  const plugins = (rows.results ?? []).map(pluginFromRow)
  const trustMap = await getCatalogTrustMap(
    db,
    plugins.map((plugin) => ({ id: plugin.id, version: plugin.version })),
  )
  return {
    plugins: plugins.map((plugin) => {
      const counts = trustMap.get(plugin.id)
      return counts ? { ...plugin, trust: counts } : plugin
    }),
    total,
    facets,
  }
}

export async function getPluginRow(
  db: D1Database,
  id: string,
): Promise<PluginRow | null> {
  return (await db
    .prepare("SELECT * FROM plugins WHERE id = ?1")
    .bind(id)
    .first<PluginRow>()) as PluginRow | null
}

export async function getVersionRow(
  db: D1Database,
  id: string,
  version: string,
): Promise<VersionRow | null> {
  return (await db
    .prepare(
      "SELECT * FROM plugin_versions WHERE plugin_id = ?1 AND version = ?2",
    )
    .bind(id, version)
    .first<VersionRow>()) as VersionRow | null
}

export async function getComments(
  db: D1Database,
  id: string,
): Promise<MarketComment[]> {
  const result = await db
    .prepare(
      "SELECT * FROM plugin_comments WHERE plugin_id = ?1 ORDER BY created_at DESC LIMIT 200",
    )
    .bind(id)
    .all<CommentRow>()
  return (result.results ?? []).map((row) => ({
    id: row.id,
    author: row.author,
    authorKind: row.author_kind,
    body: row.body,
    createdAt: row.created_at,
  }))
}

export async function addComment(
  db: D1Database,
  id: string,
  author: string,
  authorKind: string,
  body: string,
): Promise<MarketComment> {
  const row: CommentRow = {
    id: crypto.randomUUID(),
    plugin_id: id,
    author,
    author_kind: authorKind,
    body,
    created_at: Date.now(),
  }
  await db
    .prepare(
      "INSERT INTO plugin_comments (id, plugin_id, author, author_kind, body, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )
    .bind(
      row.id,
      row.plugin_id,
      row.author,
      row.author_kind,
      row.body,
      row.created_at,
    )
    .run()
  return {
    id: row.id,
    author: row.author,
    authorKind: row.author_kind,
    body: row.body,
    createdAt: row.created_at,
  }
}
