"no action"
import { marketplaceWriteAuth } from "../../lib/auth"
import { vendorList } from "../../lib/vendor-review"

export async function onRequestGet({
  request,
  env,
}: EventContext<Env, string, never>) {
  if (!(await marketplaceWriteAuth(env.DB, request, env.MARKETPLACE_TOKEN)))
    return Response.json({ error: "unauthorized" }, { status: 401 })
  return Response.json({
    files: await vendorList(env.DB, new URL(request.url).searchParams),
  })
}
