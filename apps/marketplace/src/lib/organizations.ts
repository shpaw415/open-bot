import {
  isOrganizationPricing,
  type OrganizationPricing,
} from "@open-bot/plugin-kit"
import {
  blockedRelease,
  getVersionRow,
  type PluginRow,
  type VersionRow,
} from "./db"

export function organizationAdmin(db: D1Database, id: string, user: string) {
  return db
    .prepare(`SELECT o.name FROM organizations o JOIN organization_admins a
    ON a.organization_id=o.id WHERE o.id=?1 AND a.user_id=?2`)
    .bind(id, user)
    .first<{ name: string }>()
}

function offer(row: VersionRow | null) {
  if (row?.security_status !== "pass" || blockedRelease(row)) return null
  try {
    const pricing = JSON.parse(row.manifest)?.pricing?.organization
    return isOrganizationPricing(pricing) ? pricing : null
  } catch {
    return null
  }
}

export async function listingOffer(db: D1Database, plugin: PluginRow) {
  if (plugin.status !== "approved" || !plugin.price_cents) return null
  return offer(await getVersionRow(db, plugin.id, plugin.latest_version))
}

export function quote(plan: OrganizationPricing, seats: unknown) {
  if (plan.model === "unlimited")
    return seats == null ? { amount: plan.amount, seats: null } : null
  if (
    typeof seats !== "number" ||
    !Number.isInteger(seats) ||
    seats < 1 ||
    seats > 1_000_000
  )
    return null
  if (plan.model === "tiered")
    return plan.tiers.find((t) => t.seats === seats) ?? null
  const amount = plan.amount * seats
  return amount <= 99_999_999 ? { amount, seats } : null
}

export async function entitlement(
  db: D1Database,
  keyId: string,
  plugin: PluginRow,
  version: string,
  seats?: number,
  expectedOrg?: string,
) {
  const denied = (code: string, status = 403) =>
    Response.json({ licensed: false, code, error: code }, { status })
  const instance = await db
    .prepare(`SELECT organization_id FROM organization_instances i
    JOIN api_keys k ON k.id=i.key_id WHERE i.key_id=?1 AND k.revoked_at IS NULL`)
    .bind(keyId)
    .first<{ organization_id: string }>()
  if (
    !instance ||
    (expectedOrg !== undefined && expectedOrg !== instance.organization_id)
  )
    return denied("instance_not_registered")
  const organizationId = instance.organization_id
  const pluginId = plugin.id
  if (seats === 0) {
    await db
      .prepare(`DELETE FROM organization_allocations WHERE key_id=?1 AND plugin_id=?2
      AND EXISTS (SELECT 1 FROM organization_instances WHERE key_id=?1 AND organization_id=?3)`)
      .bind(keyId, pluginId, organizationId)
      .run()
    return Response.json({
      organizationId,
      pluginId,
      licensed: false,
      allocated: 0,
    })
  }
  const release = await getVersionRow(db, pluginId, version)
  const latest = await getVersionRow(db, pluginId, plugin.latest_version)
  // Keep pinned reviewed (`pass`) releases entitled even if a newer oversized
  // `unreviewed` version becomes `latest_version`; still revoke if the plugin
  // is unapproved, free, or a newer `pass` release withdrew org pricing.
  const listingOk =
    plugin.status === "approved" &&
    Boolean(plugin.price_cents) &&
    !!latest &&
    !blockedRelease(latest) &&
    (Boolean(offer(latest)) || latest?.security_status === "unreviewed")
  if (!offer(release) || !listingOk)
    return denied("organization_distribution_unavailable")

  // Admission and replacement are one SQLite statement: concurrent instances
  // cannot both claim the final seat. A denied resize keeps the old allocation.
  if (seats !== undefined) {
    const write = await db
      .prepare(`INSERT INTO organization_allocations(key_id,plugin_id,seats)
      SELECT i.key_id,c.plugin_id,?3 FROM organization_instances i
      JOIN api_keys k ON k.id=i.key_id JOIN organization_capacity c USING(organization_id)
      WHERE i.key_id=?1 AND c.plugin_id=?2 AND i.organization_id=?4 AND k.revoked_at IS NULL
      AND (c.capacity IS NULL OR c.capacity >= ?3 + COALESCE((SELECT SUM(seats) FROM organization_usage
        WHERE organization_id=?4 AND plugin_id=?2 AND key_id<>?1),0))
      ON CONFLICT(key_id,plugin_id) DO UPDATE SET seats=excluded.seats`)
      .bind(keyId, pluginId, seats, organizationId)
      .run()
    if (!write.meta.changes)
      return denied("organization_license_or_capacity_required", 402)
  }
  const state = await db
    .prepare(`SELECT c.capacity,COALESCE(SUM(u.seats),0) AS used,
      COALESCE(MAX(CASE WHEN u.key_id=?1 THEN u.seats END),0) AS allocated
    FROM organization_capacity c LEFT JOIN organization_usage u USING(organization_id,plugin_id)
    WHERE c.plugin_id=?2 AND c.organization_id=?3 GROUP BY c.organization_id,c.plugin_id`)
    .bind(keyId, pluginId, organizationId)
    .first<{ capacity: number | null; used: number; allocated: number }>()
  if (!state) return denied("organization_license_required", 402)
  const licensed =
    state.allocated > 0 &&
    (seats === undefined || state.allocated === seats) &&
    (state.capacity === null || state.used <= state.capacity)
  return Response.json(
    { organizationId, pluginId, version, ...state, licensed },
    {
      status: licensed || seats === undefined ? 200 : 409,
      headers: { "cache-control": "no-store" },
    },
  )
}
