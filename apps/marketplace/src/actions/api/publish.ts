"no action"

import {
  declaresWorker,
  workerDistributionRefusal,
  workerMarketplace,
  type PluginManifest,
  REVIEW_MANIFEST_CHARS,
  validatePluginManifest,
} from "@open-bot/plugin-kit"
import { marketplaceWriteAuth, touchApiKey } from "../../lib/auth"
import {
  getPluginRow,
  getVersionRow,
  pluginFromRow,
  publicationDependencies,
} from "../../lib/db"
import { revalidatePluginPage } from "../../lib/page-cache"
import { inlineReadmeImages } from "../../lib/readme-images"
import { publishOwnerAllowed, shouldQueueReview } from "../../lib/review-state"
import {
  applySecurityReview,
  claimPublishQuota,
  enqueueSecurityReview,
  queuedPublishBody,
  reviewViewFromRow,
  runInlineReview,
  schemaSelfCheck,
} from "../../lib/review-store"
import { fetchReadme } from "../../lib/security"

// Publishers can discover the separate contract before preparing a release.
export function onRequestGet() {
  return Response.json(
    { workerReview: workerMarketplace },
    { headers: { "cache-control": "no-store" } },
  )
}

const enqueueError = {
  status: "error" as const,
  findings: [],
  notes: [],
  severity: null,
  artifactKey: null,
  artifactSha256: null,
  issueUrl: null,
  error: "failed to enqueue security review",
}

export async function onRequestPost(context: EventContext<Env, never, never>) {
  const { DB, MARKETPLACE_TOKEN } = context.env
  const writer = await marketplaceWriteAuth(
    DB,
    context.request,
    MARKETPLACE_TOKEN,
  )
  if (!writer) return Response.json({ error: "unauthorized" }, { status: 401 })
  // Migration guard (the 0005 lesson): a Pages deploy that lands before the
  // remote D1 migrate must fail with a diagnosable error instead of a raw
  // D1 500 on every publish.
  const schema = await schemaSelfCheck(DB)
  if (!schema.ok) {
    return Response.json(
      { error: schema.error, code: "migration_missing" },
      { status: 503 },
    )
  }
  if (writer.keyId) void touchApiKey(DB, writer.keyId).catch(() => undefined)
  let body: { manifest?: unknown; notes?: unknown; workerContract?: unknown }
  try {
    body = (await context.request.json()) as typeof body
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 })
  }
  if (declaresWorker(body?.manifest) || body?.workerContract !== undefined) {
    const refusal = workerDistributionRefusal(
      body.manifest,
      body.workerContract,
    )
    return Response.json(refusal, {
      status:
        refusal.code === "worker_contract_required"
          ? 409
          : refusal.code === "worker_manifest_invalid"
            ? 400
            : 403,
    })
  }
  const result = validatePluginManifest(body?.manifest)
  if (!result.ok) {
    return Response.json(
      { error: "invalid manifest", issues: result.issues },
      { status: 400 },
    )
  }
  if (result.manifest.services?.exports)
    return Response.json(
      {
        error: "Service workers are limited to operator-approved local installations",
        code: "service_local_only",
      },
      { status: 403 },
    )
  const existing = await getPluginRow(DB, result.manifest.id)
  if (
    !publishOwnerAllowed(
      Boolean(existing),
      existing?.owner_user_id,
      writer.userId,
    )
  ) {
    return Response.json(
      { error: "not the plugin owner", code: "plugin_owner" },
      { status: 403 },
    )
  }
  // The server's history, not a caller-selected API minimum, determines eligibility.
  if (!result.manifest.configuration) {
    const enrolled = existing && await DB.prepare(
      "SELECT 1 FROM plugin_versions WHERE plugin_id = ? AND json_type(manifest, '$.configuration') IS NOT NULL LIMIT 1",
    ).bind(result.manifest.id).first()
    if (!existing || enrolled)
      return Response.json(
        {
          error: "Declare CLI workflows and installed checks (API 1.13.0)",
          code: "configuration_required",
        },
        { status: 400 },
      )
  }
  // Store and review the validated submission. Only the listing resolves
  // a placeholder author to the publisher's display name.
  const manifest: PluginManifest = result.manifest
  // The reviewer reads at most REVIEW_MANIFEST_CHARS of manifest JSON
  // (security-relevant fields first) — a manifest past that window would
  // ship content no reviewer ever saw. (Payload bytes are enforced per-file
  // and in total at review time, against the real tarball.)
  const manifestChars = JSON.stringify(manifest).length
  if (manifestChars > REVIEW_MANIFEST_CHARS) {
    return Response.json(
      {
        error: `manifest is ${manifestChars} chars; the security review window is ${REVIEW_MANIFEST_CHARS} — trim skills, personas, tools, or cron content`,
      },
      { status: 400 },
    )
  }
  const dependencies = await publicationDependencies(DB, manifest)
  if (dependencies.error)
    return Response.json(
      { error: dependencies.error, code: "dependency_unavailable" },
      { status: 409 },
    )
  const quota = await claimPublishQuota(
    DB,
    writer.userId,
    manifest.id,
    manifest.version,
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
  const notes =
    typeof body.notes === "string" ? body.notes.slice(0, 4000) : null
  const queue = shouldQueueReview(
    Boolean(context.env.SECURITY_REVIEW),
    new URL(context.request.url).hostname,
    context.env.SECURITY_REVIEW_ASYNC,
  )
  // On queued updates to a new version of an existing plugin, enqueueSecurityReview
  // does not touch the live listing (review-worker re-fetches and inlines images
  // when the new version passes), so skip redundant image fetching here.
  const willTouchListing =
    !queue || !existing || existing.latest_version === manifest.version
  const readme = willTouchListing
    ? await fetchReadme(
        manifest.repo,
        `v${manifest.version}`,
        context.env.GITHUB_TOKEN,
      )
    : null
  // The listing stores the README with images inlined as base64 data URIs
  // (the marketplace renderer never loads remote images). The review still
  // reads the raw text.
  const displayReadme = readme
    ? await inlineReadmeImages(readme, {
        repo: manifest.repo,
        tag: `v${manifest.version}`,
        githubToken: context.env.GITHUB_TOKEN,
      })
    : null
  const queued = await enqueueSecurityReview(
    context.env,
    manifest,
    displayReadme,
    notes,
    existing ? null : writer.userId,
    writer.userId,
  )
  if (queue && context.env.SECURITY_REVIEW) {
    try {
      await context.env.SECURITY_REVIEW.send({
        pluginId: manifest.id,
        version: manifest.version,
        enqueuedAt: queued.enqueuedAt,
      })
    } catch (error) {
      console.error("security review enqueue failed", error)
      await applySecurityReview(
        context.env,
        manifest,
        enqueueError,
        queued.enqueuedAt,
        displayReadme,
      )
      return Response.json(
        { error: "failed to enqueue security review" },
        { status: 503 },
      )
    }
  } else {
    // No queue consumer on this host: the review runs inline, with the same
    // single stricter retry and the same structured failure detail.
    const review = await runInlineReview(
      context.env,
      manifest,
      readme,
      writer.userId,
    )
    await applySecurityReview(
      context.env,
      manifest,
      review,
      queued.enqueuedAt,
      displayReadme,
    )
  }
  const row = await getPluginRow(DB, manifest.id)
  const version = await getVersionRow(DB, manifest.id, manifest.version)
  await revalidatePluginPage(manifest.id, context).catch(() => undefined)
  return Response.json(
    queuedPublishBody(
      manifest,
      row?.status ?? "pending",
      readme !== null,
      row ? pluginFromRow(row) : null,
      version ? reviewViewFromRow(version) : queued.review,
    ),
  )
}
