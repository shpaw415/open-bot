"no action"

import { revalidatePluginPage } from "../../../../lib/page-cache"
import {
  claimTrustMutationQuota,
  deleteTrustRating,
  getTrustSummary,
  isPluginAuthor,
  isPublishableTrustStatus,
  normalizeTrustReason,
  trustTarget,
  trustUserAuth,
  upsertTrustRating,
} from "../../../../lib/trust"

async function ratingLimit(db: D1Database, userId: string) {
  const quota = await claimTrustMutationQuota(db, userId)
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
}

export async function onRequestGet(context: EventContext<Env, "id", never>) {
  const id = decodeURIComponent(context.params.id as string)
  const requested = new URL(context.request.url).searchParams.get("version")
  const row = await trustTarget(context.env.DB, id, requested)
  if (!row) {
    return Response.json({ error: "plugin not found" }, { status: 404 })
  }
  const { version } = row
  if (!version || !isPublishableTrustStatus(row.security_status)) {
    return Response.json({ error: "version not found" }, { status: 404 })
  }
  const auth = await trustUserAuth(context.env.DB, context.request, false)
  const viewerUserId = auth && "userId" in auth ? auth.userId : null
  const viewerIsAuthor = isPluginAuthor(
    row.owner_user_id,
    row.review_requester,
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
  const raw: unknown = await context.request.json().catch(() => null)
  const body =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as { version?: unknown; verdict?: unknown; reason?: unknown })
      : null
  const row = await trustTarget(context.env.DB, id, body?.version)
  if (!row) {
    return Response.json({ error: "plugin not found" }, { status: 404 })
  }
  if (!body) {
    return Response.json({ error: "invalid json" }, { status: 400 })
  }
  const verdict = body.verdict
  if (verdict !== "trustworthy" && verdict !== "untrustworthy") {
    return Response.json(
      { error: 'verdict must be "trustworthy" or "untrustworthy"' },
      { status: 400 },
    )
  }
  const { version } = row
  if (!version) {
    return Response.json({ error: "version not found" }, { status: 404 })
  }
  if (!isPublishableTrustStatus(row.security_status)) {
    return Response.json(
      {
        error: "Only published plugin versions can be rated.",
        code: "version_not_ratable",
      },
      { status: 400 },
    )
  }
  if (isPluginAuthor(row.owner_user_id, row.review_requester, auth.userId)) {
    return Response.json(
      {
        error: "Plugin authors cannot rate their own plugin.",
        code: "self_vote_forbidden",
      },
      { status: 403 },
    )
  }
  const checked = normalizeTrustReason(verdict, body.reason)
  if (!checked.ok) {
    return Response.json({ error: checked.error }, { status: 400 })
  }
  const limited = await ratingLimit(context.env.DB, auth.userId)
  if (limited) return limited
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
  const requested = new URL(context.request.url).searchParams.get("version")
  const row = await trustTarget(context.env.DB, id, requested)
  if (!row) {
    return Response.json({ error: "plugin not found" }, { status: 404 })
  }
  const { version } = row
  if (!version) {
    return Response.json({ error: "version not found" }, { status: 404 })
  }
  const limited = await ratingLimit(context.env.DB, auth.userId)
  if (limited) return limited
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
    row.review_requester,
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
