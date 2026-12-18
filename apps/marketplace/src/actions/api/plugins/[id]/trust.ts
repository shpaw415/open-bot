"no action"

import { getPluginRow, getVersionRow } from "../../../../lib/db"
import { revalidatePluginPage } from "../../../../lib/page-cache"
import {
  claimTrustMutationQuota,
  deleteTrustRating,
  getTrustSummary,
  isPluginAuthor,
  isPublishableTrustStatus,
  normalizeTrustReason,
  type TrustVerdict,
  trustUserAuth,
  upsertTrustRating,
} from "../../../../lib/trust"

export async function onRequestGet(context: EventContext<Env, "id", never>) {
  const id = decodeURIComponent(context.params.id as string)
  const row = await getPluginRow(context.env.DB, id)
  if (!row || row.status !== "approved") {
    return Response.json({ error: "plugin not found" }, { status: 404 })
  }
  const url = new URL(context.request.url)
  const version = url.searchParams.get("version")?.trim() || row.latest_version
  const verRow = await getVersionRow(context.env.DB, id, version)
  if (!verRow || !isPublishableTrustStatus(verRow.security_status)) {
    return Response.json({ error: "version not found" }, { status: 404 })
  }
  const auth = await trustUserAuth(context.env.DB, context.request, false)
  const viewerUserId = auth && "userId" in auth ? auth.userId : null
  const viewerIsAuthor = isPluginAuthor(
    row.owner_user_id,
    verRow.review_requester,
    viewerUserId,
  )
  const trust = await getTrustSummary(
    context.env.DB,
    id,
    version,
    viewerUserId,
    viewerIsAuthor,
  )
  return Response.json({ trust })
}

export async function onRequestPost(context: EventContext<Env, "id", never>) {
  const auth = await trustUserAuth(context.env.DB, context.request, true)
  if (!auth) {
    return Response.json(
      {
        error:
          "Sign in with a marketplace account or personal API key to rate plugins.",
      },
      { status: 401 },
    )
  }
  if ("csrfRejected" in auth) {
    return Response.json(
      { error: "cross-origin request refused" },
      { status: 403 },
    )
  }
  const id = decodeURIComponent(context.params.id as string)
  const row = await getPluginRow(context.env.DB, id)
  if (!row || row.status !== "approved") {
    return Response.json({ error: "plugin not found" }, { status: 404 })
  }
  let raw: unknown
  try {
    raw = await context.request.json()
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 })
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return Response.json({ error: "invalid json" }, { status: 400 })
  }
  const body = raw as { version?: unknown; verdict?: unknown; reason?: unknown }
  const verdict = body.verdict
  if (verdict !== "trustworthy" && verdict !== "untrustworthy") {
    return Response.json(
      { error: 'verdict must be "trustworthy" or "untrustworthy"' },
      { status: 400 },
    )
  }
  const version =
    typeof body.version === "string" && body.version.trim()
      ? body.version.trim()
      : row.latest_version
  const verRow = await getVersionRow(context.env.DB, id, version)
  if (!verRow) {
    return Response.json({ error: "version not found" }, { status: 404 })
  }
  if (!isPublishableTrustStatus(verRow.security_status)) {
    return Response.json(
      {
        error: "Only published plugin versions can be rated.",
        code: "version_not_ratable",
      },
      { status: 400 },
    )
  }
  if (isPluginAuthor(row.owner_user_id, verRow.review_requester, auth.userId)) {
    return Response.json(
      {
        error: "Plugin authors cannot rate their own plugin.",
        code: "self_vote_forbidden",
      },
      { status: 403 },
    )
  }
  const checked = normalizeTrustReason(verdict as TrustVerdict, body.reason)
  if (!checked.ok) {
    return Response.json({ error: checked.error }, { status: 400 })
  }
  const quota = await claimTrustMutationQuota(context.env.DB, auth.userId)
  if (!quota.ok) {
    return Response.json(
      {
        error: `Rating rate limit reached (${quota.limit} updates per hour). Try again later.`,
        code: "trust_rate_limit",
        retryAfterSeconds: quota.retryAfterSeconds,
      },
      {
        status: 429,
        headers: { "retry-after": String(quota.retryAfterSeconds) },
      },
    )
  }
  const saved = await upsertTrustRating(context.env.DB, {
    pluginId: id,
    version,
    userId: auth.userId,
    verdict,
    reason: checked.reason,
  })
  if (!saved.ok) {
    return Response.json(
      { error: saved.error, code: saved.code },
      { status: 503 },
    )
  }
  if (saved.changed) {
    await revalidatePluginPage(id, context).catch(() => undefined)
  }
  const trust = await getTrustSummary(
    context.env.DB,
    id,
    version,
    auth.userId,
    false,
  )
  return Response.json({ trust })
}

export async function onRequestDelete(context: EventContext<Env, "id", never>) {
  const auth = await trustUserAuth(context.env.DB, context.request, true)
  if (!auth) {
    return Response.json(
      {
        error:
          "Sign in with a marketplace account or personal API key to update your rating.",
      },
      { status: 401 },
    )
  }
  if ("csrfRejected" in auth) {
    return Response.json(
      { error: "cross-origin request refused" },
      { status: 403 },
    )
  }
  const id = decodeURIComponent(context.params.id as string)
  const row = await getPluginRow(context.env.DB, id)
  if (!row || row.status !== "approved") {
    return Response.json({ error: "plugin not found" }, { status: 404 })
  }
  const url = new URL(context.request.url)
  const version = url.searchParams.get("version")?.trim() || row.latest_version
  const verRow = await getVersionRow(context.env.DB, id, version)
  if (!verRow) {
    return Response.json({ error: "version not found" }, { status: 404 })
  }
  const quota = await claimTrustMutationQuota(context.env.DB, auth.userId)
  if (!quota.ok) {
    return Response.json(
      {
        error: `Rating rate limit reached (${quota.limit} updates per hour). Try again later.`,
        code: "trust_rate_limit",
        retryAfterSeconds: quota.retryAfterSeconds,
      },
      {
        status: 429,
        headers: { "retry-after": String(quota.retryAfterSeconds) },
      },
    )
  }
  const removed = await deleteTrustRating(
    context.env.DB,
    id,
    version,
    auth.userId,
  )
  if (!removed.ok) {
    return Response.json(
      { error: removed.error, code: removed.code },
      { status: 503 },
    )
  }
  if (removed.deleted) {
    await revalidatePluginPage(id, context).catch(() => undefined)
  }
  const viewerIsAuthor = isPluginAuthor(
    row.owner_user_id,
    verRow.review_requester,
    auth.userId,
  )
  const trust = await getTrustSummary(
    context.env.DB,
    id,
    version,
    auth.userId,
    viewerIsAuthor,
  )
  return Response.json({ trust })
}
