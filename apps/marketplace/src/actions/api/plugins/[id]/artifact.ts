"no action"

import { apiKeyAuth, touchApiKey } from "../../../../lib/auth"
import { getPluginRow, getVersions } from "../../../../lib/db"
import { hasLicense } from "../../../../lib/purchases"
import { entitlement } from "../../../../lib/organizations"

// Streams the security-reviewed release tarball stored in R2 at publish time
// to open-bot instances, which extract the manifest's declared payload files
// from it at install. Auth: instance token or a marketplace user API key.
// Paid plugins additionally require the API key's user to hold an active
// (paid, non-refunded) purchase — a lifetime license incl. updates.
export async function onRequestGet(context: EventContext<Env, "id", never>) {
  const { DB, MARKETPLACE_TOKEN, RELEASES } = context.env
  const apiKey = await apiKeyAuth(DB, context.request)
  if (apiKey) void touchApiKey(DB, apiKey.keyId).catch(() => undefined)
  const header = context.request.headers.get("authorization") ?? ""
  const tokened =
    /^Bearer\s+/i.test(header) &&
    header.replace(/^Bearer\s+/i, "") === MARKETPLACE_TOKEN
  if (!tokened && !apiKey) {
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  const id = decodeURIComponent(context.params.id as string)
  const row = await getPluginRow(DB, id)
  if (!row) return Response.json({ error: "plugin not found" }, { status: 404 })
  if (row.status === "rejected") {
    return Response.json(
      { error: "this plugin has been rejected on the marketplace" },
      { status: 403 },
    )
  }
  const priceCents = row.price_cents ?? 0
  const url = new URL(context.request.url)
  const version = url.searchParams.get("version") ?? row.latest_version
  const organizationId = url.searchParams.get("organizationId")
  if (organizationId !== null) {
    if (!apiKey)
      return Response.json(
        { error: "instance account key required" },
        { status: 401 },
      )
    const result = await entitlement(
      DB,
      apiKey.keyId,
      row,
      version,
      undefined,
      organizationId,
    )
    if (!result.ok) return result
    if (!((await result.json()) as { licensed: boolean }).licensed)
      return Response.json(
        { error: "seat allocation required" },
        { status: 402 },
      )
  } else if (priceCents > 0) {
    // The author's own key is a license (post-publish verification installs —
    // same owner_user_id identity the publish flow enforces).
    const author = Boolean(apiKey && row.owner_user_id === apiKey.userId)
    if (!author && (!apiKey || !(await hasLicense(DB, apiKey.userId, id)))) {
      return Response.json(
        {
          error:
            "this plugin requires a purchase — buy it on the marketplace with your account, then install",
          code: "purchase_required",
          priceCents,
        },
        { status: 402 },
      )
    }
  }
  const versions = await getVersions(DB, id)
  const match = versions.find((item) => item.version === version)
  if (!match) {
    return Response.json({ error: "version not found" }, { status: 404 })
  }
  if (
    match.security_status !== "pass" &&
    match.security_status !== "unreviewed"
  ) {
    return Response.json(
      { error: "artifact is not available for this review status" },
      { status: 403 },
    )
  }
  if (!match.artifact_key || !RELEASES) {
    return Response.json(
      { error: "no reviewed artifact stored for this version" },
      { status: 404 },
    )
  }
  const object = await RELEASES.get(match.artifact_key)
  if (!object) {
    return Response.json({ error: "artifact missing" }, { status: 404 })
  }
  const headers = new Headers()
  headers.set("cache-control", "private, no-store")
  headers.set("content-type", "application/gzip")
  headers.set("x-artifact-version", match.version)
  if (match.artifact_sha256) {
    headers.set("x-artifact-sha256", match.artifact_sha256)
  }
  return new Response(object.body, { headers })
}
