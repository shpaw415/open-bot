"no action"

import { STACK_MAX_BYTES } from "@open-bot/plugin-kit"
import { marketplaceWriteAuth, touchApiKey } from "../../../lib/auth"
import { claimPublishQuota } from "../../../lib/review-store"
import {
  precheckPublishStack,
  publishStack,
  searchStacks,
  stacksSchemaSelfCheck,
} from "../../../lib/stacks"

const MAX_PUBLISH_REQUEST_BYTES = STACK_MAX_BYTES + 16_384

export async function onRequestGet(context: EventContext<Env, never, never>) {
  const schema = await stacksSchemaSelfCheck(context.env.DB)
  if (!schema.ok) {
    return Response.json(
      { error: schema.error, code: "migration_missing" },
      { status: 503 },
    )
  }
  const url = new URL(context.request.url)
  const sortParam = url.searchParams.get("sort")
  const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "", 10)
  const offsetParam = Number.parseInt(url.searchParams.get("offset") ?? "", 10)
  const result = await searchStacks(context.env.DB, {
    q: url.searchParams.get("q") ?? undefined,
    category: url.searchParams.get("category") ?? undefined,
    pluginId: url.searchParams.get("pluginId") ?? undefined,
    hasTour: url.searchParams.get("hasTour") === "1",
    sort: sortParam === "new" || sortParam === "name" ? sortParam : "popular",
    limit: Number.isFinite(limitParam) ? limitParam : undefined,
    offset: Number.isFinite(offsetParam) ? offsetParam : undefined,
  })
  return Response.json(result)
}

export async function onRequestPost(context: EventContext<Env, never, never>) {
  const { DB, MARKETPLACE_TOKEN } = context.env
  const writer = await marketplaceWriteAuth(
    DB,
    context.request,
    MARKETPLACE_TOKEN,
  )
  if (!writer) return Response.json({ error: "unauthorized" }, { status: 401 })
  const schema = await stacksSchemaSelfCheck(DB)
  if (!schema.ok) {
    return Response.json(
      { error: schema.error, code: "migration_missing" },
      { status: 503 },
    )
  }
  if (writer.keyId) void touchApiKey(DB, writer.keyId).catch(() => undefined)
  const contentLength = Number(
    context.request.headers.get("content-length") ?? "0",
  )
  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_PUBLISH_REQUEST_BYTES
  ) {
    return Response.json({ error: "request body too large" }, { status: 413 })
  }
  const rawText = await context.request.text()
  if (
    new TextEncoder().encode(rawText).byteLength > MAX_PUBLISH_REQUEST_BYTES
  ) {
    return Response.json({ error: "request body too large" }, { status: 413 })
  }
  let parsedBody: unknown
  try {
    parsedBody = JSON.parse(rawText)
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 })
  }
  if (
    !parsedBody ||
    typeof parsedBody !== "object" ||
    Array.isArray(parsedBody)
  ) {
    return Response.json({ error: "invalid json" }, { status: 400 })
  }
  const body = parsedBody as { manifest?: unknown; notes?: unknown }
  const rawManifest = body.manifest ?? body

  // Validate schema, ownership, moderation status, and version uniqueness BEFORE
  // charging daily publish quota so typos or duplicate versions do not burn quota.
  const pre = await precheckPublishStack(DB, rawManifest, writer.userId)
  if (!pre.ok) {
    return Response.json(
      {
        error: pre.error,
        ...(pre.code ? { code: pre.code } : {}),
        ...(pre.issues ? { issues: pre.issues } : {}),
      },
      { status: pre.status },
    )
  }

  const quota = await claimPublishQuota(
    DB,
    writer.userId,
    `stack:${pre.stack.id}`,
    pre.stack.version,
    context.env.PUBLISH_DAILY_LIMIT,
  )
  if (!quota.ok) {
    return Response.json(
      {
        error: `publish rate limit reached (${quota.limit} publishes per 24h) — try again in ${Math.ceil(quota.retryAfterSeconds / 60)} minute(s)`,
        code: "publish_rate_limit",
        retryAfterSeconds: quota.retryAfterSeconds,
      },
      {
        status: 429,
        headers: { "retry-after": String(quota.retryAfterSeconds) },
      },
    )
  }

  const notes = typeof body.notes === "string" ? body.notes : null
  const result = await publishStack(DB, rawManifest, writer.userId, notes)
  if (!result.ok) {
    return Response.json(
      {
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
        ...(result.issues ? { issues: result.issues } : {}),
      },
      { status: result.status },
    )
  }
  return Response.json(result.detail, { status: 201 })
}
