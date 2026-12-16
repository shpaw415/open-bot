"no action"

import { apiKeyAuth } from "../../../../lib/auth"
import { getPluginRow } from "../../../../lib/db"
import { issuesSchemaSelfCheck } from "../../../../lib/issues"

type Context = EventContext<Env, "id", never>

async function owner({ env, request, params }: Context) {
  const key = await apiKeyAuth(env.DB, request)
  if (!key)
    return Response.json({ error: "Account key required" }, { status: 401 })
  const plugin = await getPluginRow(env.DB, String(params.id))
  if (plugin?.owner_user_id !== key.userId)
    return Response.json({ error: "Not the plugin owner" }, { status: 403 })
  const schema = await issuesSchemaSelfCheck(env.DB)
  if (!schema.ok)
    return Response.json(
      { error: schema.error, code: "migration_missing" },
      { status: 503 },
    )
  return key.userId
}

export async function onRequestGet(ctx: Context) {
  const user = await owner(ctx)
  if (user instanceof Response) return user
  const { results } = await ctx.env.DB.prepare(
    `SELECT id, kind, title, detail, hits FROM issues
     WHERE plugin_id = ?1 AND status = 'open' AND reporter_user_id IS NOT ?2
     ORDER BY created_at, id LIMIT 1`,
  )
    .bind(ctx.params.id, user)
    .all()
  return Response.json(
    { issues: results },
    { headers: { "cache-control": "no-store" } },
  )
}

export async function onRequestPost(ctx: Context) {
  const user = await owner(ctx)
  if (user instanceof Response) return user
  const body = await ctx.request
    .json<{ id: string; decision: string; hits: number }>()
    .catch(() => null)
  if (
    !body ||
    typeof body.id !== "string" ||
    !Number.isSafeInteger(body.hits) ||
    !["Accept", "Won't fix", "Not relevant"].includes(body.decision)
  )
    return Response.json({ error: "Invalid issue decision" }, { status: 400 })
  const status = body.decision === "Accept" ? "done" : "wontfix"
  const result = await ctx.env.DB.prepare(
    `UPDATE issues SET status = ?4, note = ?5, resolved_at = ?6
     WHERE plugin_id = ?1 AND id = ?2 AND status = 'open' AND hits = ?7
       AND reporter_user_id IS NOT ?3
       AND EXISTS (SELECT 1 FROM plugins WHERE id = ?1 AND owner_user_id = ?3)`,
  )
    .bind(
      ctx.params.id,
      body.id,
      user,
      status,
      status === "done" ? "Accepted for Plugin Creator review" : body.decision,
      Date.now(),
      body.hits,
    )
    .run()
  if (!result.meta.changes)
    return Response.json(
      { error: "Issue changed or already closed" },
      { status: 409 },
    )
  return Response.json({ id: body.id, status, decision: body.decision })
}
