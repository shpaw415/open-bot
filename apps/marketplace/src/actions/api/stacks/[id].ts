"no action"

import {
  adminAuthorized,
  marketplaceWriteAuth,
  touchApiKey,
} from "../../../lib/auth"
import {
  deleteStack,
  getStackDetail,
  safeDecodeParam,
  stacksSchemaSelfCheck,
} from "../../../lib/stacks"

export async function onRequestGet(context: EventContext<Env, "id", never>) {
  const schema = await stacksSchemaSelfCheck(context.env.DB)
  if (!schema.ok) {
    return Response.json(
      { error: schema.error, code: "migration_missing" },
      { status: 503 },
    )
  }
  const id = safeDecodeParam(context.params.id)
  if (!id) {
    return Response.json({ error: "invalid stack id" }, { status: 400 })
  }
  const url = new URL(context.request.url)
  const requestedVersion = url.searchParams.get("version") ?? undefined
  const detail = await getStackDetail(context.env.DB, id, requestedVersion)
  if (!detail) {
    return Response.json({ error: "stack not found" }, { status: 404 })
  }
  return Response.json(detail)
}

export async function onRequestDelete(
  context: EventContext<Env, "id", never>,
) {
  const { DB, MARKETPLACE_TOKEN, ADMIN_TOKEN } = context.env
  const schema = await stacksSchemaSelfCheck(DB)
  if (!schema.ok) {
    return Response.json(
      { error: schema.error, code: "migration_missing" },
      { status: 503 },
    )
  }
  const isAdmin = await adminAuthorized(context.request, ADMIN_TOKEN)
  const writer = isAdmin
    ? null
    : await marketplaceWriteAuth(DB, context.request, MARKETPLACE_TOKEN)
  if (!isAdmin && !writer) {
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  if (writer?.keyId) void touchApiKey(DB, writer.keyId).catch(() => undefined)
  const id = safeDecodeParam(context.params.id)
  if (!id) {
    return Response.json({ error: "invalid stack id" }, { status: 400 })
  }
  const result = await deleteStack(DB, id, writer?.userId ?? null, isAdmin)
  if (!result.ok) {
    return Response.json({ error: result.error }, { status: result.status })
  }
  return Response.json({ ok: true, id })
}
