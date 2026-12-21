"no action"

import {
  declaresWorker,
  workerDistributionRefusal,
  workerMarketplace,
} from "@open-bot/plugin-kit"
import { detailFromRows, getPluginRow, getVersions } from "../../../lib/db"
import {
  getTrustSummary,
  isPluginAuthor,
  trustUserAuth,
} from "../../../lib/trust"
export async function onRequestGet(context: EventContext<Env, "id", never>) {
  const id = decodeURIComponent(context.params.id as string)
  if (!id)
    return Response.json({ error: "plugin id is required" }, { status: 400 })
  const row = await getPluginRow(context.env.DB, id)
  if (!row || row.status === "rejected") {
    return Response.json({ error: "plugin not found" }, { status: 404 })
  }
  if (row.status !== "approved") {
    return Response.json({ error: "plugin is pending review" }, { status: 403 })
  }
  const url = new URL(context.request.url)
  const versions = await getVersions(context.env.DB, id)
  const requestedVersion = url.searchParams.get("version") ?? undefined
  const detail = detailFromRows(row, versions, requestedVersion)
  if (!detail) {
    return Response.json({ error: "version not found" }, { status: 404 })
  }
  if (declaresWorker(detail.manifest))
    return Response.json(
      workerDistributionRefusal(detail.manifest, workerMarketplace.contract),
      { status: 403, headers: { "cache-control": "no-store" } },
    )
  const matchedVer = versions.find(
    (item) => item.version === detail.manifest.version,
  )
  const auth = await trustUserAuth(context.env.DB, context.request, false)
  const viewerUserId = auth && "userId" in auth ? auth.userId : null
  const viewerIsAuthor = isPluginAuthor(
    row.owner_user_id,
    matchedVer?.review_requester,
    viewerUserId,
  )
  const trust = await getTrustSummary(
    context.env.DB,
    id,
    detail.manifest.version,
    viewerUserId,
    viewerIsAuthor,
  )
  return Response.json({ ...detail, trust })
}
