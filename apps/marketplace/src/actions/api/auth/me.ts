"no action"

import { apiKeyAuth, getSessionUser, touchApiKey } from "../../../lib/auth"
import { getUserDisplayName } from "../../../lib/publish-author"

export async function onRequestGet(context: EventContext<Env, never, never>) {
  const { DB } = context.env
  const user = await getSessionUser(DB, context.request)
  if (user) return Response.json({ user })
  const apiKey = await apiKeyAuth(DB, context.request)
  if (!apiKey) return Response.json({ error: "unauthorized" }, { status: 401 })
  void touchApiKey(DB, apiKey.keyId).catch(() => undefined)
  const name = await getUserDisplayName(DB, apiKey.userId)
  return Response.json({
    user: { userId: apiKey.userId, name },
  })
}
