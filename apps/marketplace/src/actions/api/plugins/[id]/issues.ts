"no action"

import { apiKeyAuth } from "../../../../lib/auth"
import { getPluginRow } from "../../../../lib/db"
import {
  ISSUE_NOTE_MAX,
  issuesSchemaSelfCheck,
  stripIssueSecrets,
} from "../../../../lib/issues"

type Context = EventContext<Env, "id", never>

const GUARD_DECISIONS = [
  "Accept",
  "Review the plan",
  "Won't fix",
  "Not relevant",
  "Resolve",
  "Reopen",
] as const
type GuardDecision = (typeof GUARD_DECISIONS)[number]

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
  const status = new URL(ctx.request.url).searchParams.get("status") ?? "open"
  if (status !== "open" && status !== "in_progress")
    return Response.json(
      { error: "status must be open or in_progress" },
      { status: 400 },
    )
  const query =
    status === "in_progress"
      ? `SELECT id, kind, title, detail, hits, note, created_at, last_seen_at FROM issues
         WHERE plugin_id = ?1 AND status = 'in_progress' AND reporter_user_id IS NOT ?2
         ORDER BY last_seen_at DESC, id LIMIT 20`
      : `SELECT id, kind, title, detail, hits FROM issues
         WHERE plugin_id = ?1 AND status = 'open' AND reporter_user_id IS NOT ?2
         ORDER BY created_at, id LIMIT 1`
  const { results } = await ctx.env.DB.prepare(query)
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
    .json<{
      id?: unknown
      decision?: unknown
      hits?: unknown
      mode?: unknown
      note?: unknown
    }>()
    .catch(() => null)
  if (
    !body ||
    typeof body.id !== "string" ||
    !body.id ||
    typeof body.decision !== "string" ||
    !(GUARD_DECISIONS as readonly string[]).includes(body.decision)
  )
    return Response.json({ error: "Invalid issue decision" }, { status: 400 })
  const decision = body.decision as GuardDecision
  if (body.mode !== undefined && body.mode !== "in_progress")
    return Response.json({ error: "Invalid issue mode" }, { status: 400 })
  if (body.mode === "in_progress" && decision !== "Accept" && decision !== "Review the plan")
    return Response.json({ error: "Invalid issue mode" }, { status: 400 })
  let customNote: string | null = null
  if (body.note !== undefined) {
    if (typeof body.note !== "string")
      return Response.json({ error: "Invalid issue note" }, { status: 400 })
    const trimmed = stripIssueSecrets(body.note.trim())
    if (trimmed.length > ISSUE_NOTE_MAX)
      return Response.json({ error: "Issue note is too long" }, { status: 400 })
    customNote = trimmed || null
  }
  const hasHits = body.hits !== undefined
  if (hasHits && (!Number.isSafeInteger(body.hits) || Number(body.hits) < 1))
    return Response.json({ error: "Invalid issue hits" }, { status: 400 })

  const now = Date.now()
  let targetStatus: "open" | "in_progress" | "done" | "wontfix"
  let resolvedAt: number | null
  let defaultNote: string
  let whereStatus: string
  let requireHits = false

  if (decision === "Accept") {
    if (!hasHits)
      return Response.json({ error: "Invalid issue hits" }, { status: 400 })
    requireHits = true
    whereStatus = "status = 'open'"
    if (body.mode === "in_progress") {
      targetStatus = "in_progress"
      resolvedAt = null
      defaultNote = "Accepted — implementing fix"
    } else {
      // Legacy control planes omit `mode` and expect status === "done".
      targetStatus = "done"
      resolvedAt = now
      defaultNote = "Accepted for Plugin Creator review"
    }
  } else if (decision === "Review the plan") {
    if (!hasHits)
      return Response.json({ error: "Invalid issue hits" }, { status: 400 })
    requireHits = true
    whereStatus = "status = 'open'"
    targetStatus = "in_progress"
    resolvedAt = null
    defaultNote = "Plan under review"
  } else if (decision === "Won't fix" || decision === "Not relevant") {
    targetStatus = "wontfix"
    resolvedAt = now
    defaultNote = decision
    if (hasHits) {
      requireHits = true
      whereStatus = "status = 'open'"
    } else if (decision === "Won't fix") {
      whereStatus = "status = 'in_progress'"
    } else {
      return Response.json({ error: "Invalid issue hits" }, { status: 400 })
    }
  } else if (decision === "Resolve") {
    targetStatus = "done"
    resolvedAt = now
    defaultNote = "Resolved"
    whereStatus = "status IN ('open', 'in_progress')"
  } else {
    // Reopen
    targetStatus = "open"
    resolvedAt = null
    defaultNote = "Reopened for triage"
    whereStatus = "status = 'in_progress'"
  }

  const note = customNote ?? defaultNote
  const sql = `UPDATE issues SET status = ?4, note = ?5, resolved_at = ?6
     WHERE plugin_id = ?1 AND id = ?2 AND ${whereStatus}${requireHits ? " AND hits = ?7" : ""}
       AND reporter_user_id IS NOT ?3
       AND EXISTS (SELECT 1 FROM plugins WHERE id = ?1 AND owner_user_id = ?3)`
  const binds = requireHits
    ? [ctx.params.id, body.id, user, targetStatus, note, resolvedAt, Number(body.hits)]
    : [ctx.params.id, body.id, user, targetStatus, note, resolvedAt]
  const result = await ctx.env.DB.prepare(sql).bind(...binds).run()
  if (!result.meta.changes)
    return Response.json(
      { error: "Issue changed or already closed" },
      { status: 409 },
    )
  return Response.json({ id: body.id, status: targetStatus, decision })
}
