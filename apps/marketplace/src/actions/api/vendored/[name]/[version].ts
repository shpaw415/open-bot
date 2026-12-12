"no action"
import { marketplaceWriteAuth } from "../../../../lib/auth"
import { vendorList } from "../../../../lib/vendor-review"
export async function onRequestGet(
  context: EventContext<Env, "name" | "version", never>,
) {
  const { env, request } = context
  if (!(await marketplaceWriteAuth(env.DB, request, env.MARKETPLACE_TOKEN)))
    return Response.json({ error: "unauthorized" }, { status: 401 })
  const url = new URL(context.request.url)
  for (const key of ["name", "version"] as const)
    url.searchParams.set(key, decodeURIComponent(String(context.params[key])))
  return Response.json({ files: await vendorList(env.DB, url.searchParams) })
}
