"no action"

import { marketplaceWriteAuth, touchApiKey } from "../../../../lib/auth"
import {
  incrementStackDownloads,
  safeDecodeParam,
  stacksSchemaSelfCheck,
} from "../../../../lib/stacks"

export async function onRequestPost(context: EventContext<Env, "id", never>) {
  const { DB, MARKETPLACE_TOKEN } = context.env
  const writer = await marketplaceWriteAuth(
    DB,
    context.request,
    MARKETPLACE_TOKEN,
  )
  if (!writer) {
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  if (writer.keyId) void touchApiKey(DB, writer.keyId).catch(() => undefined)
  const schema = await stacksSchemaSelfCheck(DB)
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
  const ok = await incrementStackDownloads(DB, id)
  if (!ok) {
    return Response.json({ error: "stack not found" }, { status: 404 })
  }
  return Response.json({ ok: true })
}
