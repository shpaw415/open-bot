"no action"

import { apiKeyAuth } from "../../../../lib/auth"
import { getPluginRow } from "../../../../lib/db"
import { entitlement } from "../../../../lib/organizations"

type Context = EventContext<Env, "id", never>

async function handle(
  { env: { DB }, request, params }: Context,
  write: boolean,
) {
  const key = await apiKeyAuth(DB, request)
  if (!key)
    return Response.json(
      { error: "instance account key required" },
      { status: 401 },
    )
  const plugin = await getPluginRow(DB, decodeURIComponent(params.id as string))
  if (!plugin)
    return Response.json({ error: "plugin not found" }, { status: 404 })
  const query = new URL(request.url).searchParams
  let seats: number | undefined
  if (write) {
    const body = await request.json<{ seats?: number }>().catch(() => null)
    seats = body?.seats
    if (
      typeof seats !== "number" ||
      !Number.isInteger(seats) ||
      seats < 0 ||
      seats > 1_000_000
    )
      return Response.json({ error: "invalid seats" }, { status: 400 })
  }
  return entitlement(
    DB,
    key.keyId,
    plugin,
    query.get("version") ?? plugin.latest_version,
    seats,
    query.get("organizationId") ?? undefined,
  )
}

export function onRequestGet(context: Context) {
  return handle(context, false)
}
export function onRequestPost(context: Context) {
  return handle(context, true)
}
