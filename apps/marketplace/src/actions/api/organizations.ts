"no action"

import { getSessionUser } from "../../lib/auth"
import { organizationAdmin } from "../../lib/organizations"

type Context = EventContext<Env, never, never>
const fail = (error: string, status = 400) =>
  Response.json({ error }, { status })

export async function onRequestGet({ env: { DB }, request }: Context) {
  const user = await getSessionUser(DB, request)
  if (!user) return fail("unauthorized", 401)
  const rows = async (sql: string) =>
    (await DB.prepare(sql).bind(user.userId).all()).results
  const organizations = await rows(
    `SELECT o.* FROM organizations o JOIN organization_admins a ON o.id=a.organization_id WHERE user_id=?1 ORDER BY name`,
  )
  const scope = `organization_id IN (SELECT organization_id FROM organization_admins WHERE user_id=?1)`
  const details = new URL(request.url).searchParams.has("summary")
    ? {}
    : {
        admins: await rows(
          `SELECT organization_id,user_id FROM organization_admins WHERE ${scope}`,
        ),
        instances: await rows(
          `SELECT organization_id,key_id,name,revoked_at FROM organization_instances JOIN api_keys ON id=key_id WHERE ${scope}`,
        ),
        licenses: await rows(
          `SELECT c.*,COALESCE(SUM(u.seats),0) AS used FROM organization_capacity c LEFT JOIN organization_usage u USING(organization_id,plugin_id) WHERE ${scope} GROUP BY c.organization_id,c.plugin_id`,
        ),
        purchases: await rows(
          `SELECT organization_id,id,plugin_id,seats,amount_cents,status FROM purchases WHERE ${scope} ORDER BY created_at DESC LIMIT 200`,
        ),
      }
  return Response.json(
    { userId: user.userId, organizations, ...details },
    { headers: { "cache-control": "private, no-store" } },
  )
}

export async function onRequestPost({ env: { DB }, request }: Context) {
  const user = await getSessionUser(DB, request)
  if (!user) return fail("unauthorized", 401)
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    return fail("JSON required")
  const body = await request.json<Record<string, string>>().catch(() => null)
  if (
    !body ||
    typeof body !== "object" ||
    Object.values(body).some((v) => typeof v !== "string")
  )
    return fail("invalid request")
  const { action, organizationId: id, keyId, previousKeyId, userId } = body
  const name = body.name?.trim()
  if (action === "create" && name && name.length <= 80) {
    const organizationId = crypto.randomUUID()
    await DB.batch([
      DB.prepare("INSERT INTO organizations VALUES (?1,?2)").bind(
        organizationId,
        name,
      ),
      DB.prepare("INSERT INTO organization_admins VALUES (?1,?2)").bind(
        organizationId,
        user.userId,
      ),
    ])
    return Response.json({ organizationId }, { status: 201 })
  }
  if (!id || !(await organizationAdmin(DB, id, user.userId)))
    return fail("organization administrator required", 403)
  const authorized = `EXISTS (SELECT 1 FROM organization_admins WHERE organization_id=?1 AND user_id=?2)`
  const activeKey = `EXISTS (SELECT 1 FROM api_keys WHERE id=?3 AND user_id=?2 AND revoked_at IS NULL)`
  let statement: D1PreparedStatement
  if (action === "addAdmin" && userId) {
    statement = DB.prepare(
      `INSERT OR IGNORE INTO organization_admins SELECT ?1,id FROM market_users WHERE id=?3 AND ${authorized}`,
    ).bind(id, user.userId, userId)
  } else if (action === "removeAdmin" && userId) {
    statement = DB.prepare(
      `DELETE FROM organization_admins WHERE organization_id=?1 AND user_id=?3 AND ${authorized} AND EXISTS (SELECT 1 FROM organization_admins WHERE organization_id=?1 AND user_id<>?3)`,
    ).bind(id, user.userId, userId)
  } else if (action === "register" && keyId && name && name.length <= 80) {
    statement = DB.prepare(
      `INSERT OR IGNORE INTO organization_instances SELECT ?3,?1,?4 WHERE ${authorized} AND ${activeKey}`,
    ).bind(id, user.userId, keyId, name)
  } else if (
    action === "replace" &&
    keyId &&
    previousKeyId &&
    previousKeyId !== keyId
  ) {
    statement = DB.prepare(
      `UPDATE OR IGNORE organization_instances SET key_id=?3 WHERE organization_id=?1 AND key_id=?4 AND ${authorized} AND ${activeKey}`,
    ).bind(id, user.userId, keyId, previousKeyId)
  } else if (action === "unregister" && keyId) {
    statement = DB.prepare(
      `DELETE FROM organization_instances WHERE organization_id=?1 AND key_id=?3 AND ${authorized}`,
    ).bind(id, user.userId, keyId)
  } else return fail("invalid organization operation")
  const result = await statement.run()
  return result.meta.changes
    ? Response.json({ ok: true })
    : fail(
        "Check the account ID, unique instance name and unused active key. One administrator must remain.",
        409,
      )
}
