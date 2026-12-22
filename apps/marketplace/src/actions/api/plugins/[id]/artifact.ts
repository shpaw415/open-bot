"no action"

import {
  adminAuthorized,
  apiKeyAuth,
  touchApiKey,
} from "../../../../lib/auth"
import { blockedRelease, getPluginRow, getVersions } from "../../../../lib/db"
import { hasLicense } from "../../../../lib/purchases"
import { entitlement } from "../../../../lib/organizations"
import {
  normalizeRepo,
  parseGithubReleaseArtifactKey,
} from "../../../../lib/security"

const ARTIFACT_DESCRIPTOR_CONTENT_TYPE =
  "application/vnd.open-bot.artifact+json; charset=utf-8"

function parseSingleByteRange(
  header: string,
  totalSize: number,
):
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "range"; start: number; end: number; length: number } {
  const trimmed = header.trim()
  if (!trimmed) return { kind: "none" }
  const match = trimmed.match(/^bytes=(\d*)-(\d*)$/)
  if (!match) return { kind: "none" } // multi-range or non-byte units → full 200
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return { kind: "invalid" }
  if (totalSize <= 0) return { kind: "invalid" }
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" }
    const length = Math.min(suffix, totalSize)
    const start = totalSize - length
    return { kind: "range", start, end: totalSize - 1, length }
  }
  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: "invalid" }
  }
  const end = rawEnd ? Math.min(Number(rawEnd), totalSize - 1) : totalSize - 1
  if (!Number.isSafeInteger(end) || end < start) return { kind: "invalid" }
  return { kind: "range", start, end, length: end - start + 1 }
}

function ifRangeMatches(
  header: string | null,
  sha256: string | null | undefined,
): boolean {
  if (!header) return true
  if (!sha256) return false
  const trimmed = header.trim()
  // RFC 9110 §13.1.5: weak ETags MUST NOT match If-Range.
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) return false
  const cleaned = trimmed.replace(/^"|"$/g, "")
  return cleaned.toLowerCase() === sha256.toLowerCase()
}

// Streams the security-reviewed release tarball stored in R2 at publish time
// to open-bot instances, which extract the manifest's declared payload files
// from it at install. Auth: instance token or a marketplace user API key.
// Paid plugins additionally require the API key's user to hold an active
// (paid, non-refunded) purchase — a lifetime license incl. updates.
export async function onRequestGet(context: EventContext<Env, "id", never>) {
  const { DB, MARKETPLACE_TOKEN, RELEASES } = context.env
  const apiKey = await apiKeyAuth(DB, context.request)
  if (apiKey) void touchApiKey(DB, apiKey.keyId).catch(() => undefined)
  const tokened = await adminAuthorized(context.request, MARKETPLACE_TOKEN)
  if (!tokened && !apiKey) {
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  let id: string
  try {
    id = decodeURIComponent(context.params.id as string)
  } catch {
    return Response.json({ error: "invalid plugin id" }, { status: 400 })
  }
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
    blockedRelease(match) ||
    (match.security_status !== "pass" && match.security_status !== "unreviewed")
  ) {
    return Response.json(
      { error: "artifact is not available for this review status" },
      { status: 403 },
    )
  }
  const isGithubLocatorKey = Boolean(
    match.artifact_key?.startsWith("github-release:"),
  )
  const ghLocator = parseGithubReleaseArtifactKey(match.artifact_key)
  if (isGithubLocatorKey) {
    if (
      !ghLocator ||
      ghLocator.repo.toLowerCase() !== normalizeRepo(row.repo).toLowerCase() ||
      ghLocator.tag !== `v${match.version}` ||
      !match.artifact_sha256 ||
      !/^[0-9a-f]{64}$/i.test(match.artifact_sha256)
    ) {
      return Response.json(
        { error: "artifact locator integrity mismatch" },
        { status: 500 },
      )
    }
    const headers = new Headers()
    headers.set("cache-control", "private, no-store")
    headers.set("content-type", ARTIFACT_DESCRIPTOR_CONTENT_TYPE)
    headers.set("x-artifact-version", match.version)
    headers.set("x-artifact-source", "github_release")
    headers.set("x-artifact-sha256", match.artifact_sha256.toLowerCase())
    return new Response(
      JSON.stringify({
        source: "github_release",
        url: ghLocator.url,
        sha256: match.artifact_sha256.toLowerCase(),
        repo: ghLocator.repo,
        tag: ghLocator.tag,
        asset: ghLocator.asset,
        ...(ghLocator.configGuideSha256 !== undefined
          ? { configGuideSha256: ghLocator.configGuideSha256 }
          : {}),
      }),
      { status: 200, headers },
    )
  }
  if (!match.artifact_key || !RELEASES) {
    return Response.json(
      { error: "no reviewed artifact stored for this version" },
      { status: 404 },
    )
  }
  const rangeHeader = context.request.headers.get("range")
  const allowRange =
    Boolean(rangeHeader) &&
    ifRangeMatches(
      context.request.headers.get("if-range"),
      match.artifact_sha256,
    )
  if (allowRange && rangeHeader && typeof RELEASES.head === "function") {
    const head = await RELEASES.head(match.artifact_key)
    if (!head) {
      return Response.json({ error: "artifact missing" }, { status: 404 })
    }
    const parsedRange = parseSingleByteRange(rangeHeader, head.size)
    if (parsedRange.kind === "invalid") {
      const headers = new Headers({
        "cache-control": "private, no-store",
        "content-range": `bytes */${head.size}`,
        "accept-ranges": "bytes",
        "x-artifact-version": match.version,
      })
      if (match.artifact_sha256) {
        headers.set("etag", `"${match.artifact_sha256}"`)
        headers.set("x-artifact-sha256", match.artifact_sha256)
      }
      return new Response(null, { status: 416, headers })
    }
    if (parsedRange.kind === "range") {
      const partial = await RELEASES.get(match.artifact_key, {
        range: { offset: parsedRange.start, length: parsedRange.length },
      })
      if (!partial) {
        return Response.json({ error: "artifact missing" }, { status: 404 })
      }
      const headers = new Headers()
      headers.set("cache-control", "private, no-store")
      headers.set("content-type", "application/gzip")
      headers.set("accept-ranges", "bytes")
      headers.set("content-length", String(parsedRange.length))
      headers.set(
        "content-range",
        `bytes ${parsedRange.start}-${parsedRange.end}/${head.size}`,
      )
      headers.set("x-artifact-version", match.version)
      if (match.artifact_sha256) {
        headers.set("etag", `"${match.artifact_sha256}"`)
        headers.set("x-artifact-sha256", match.artifact_sha256)
      }
      return new Response(partial.body, { status: 206, headers })
    }
  }
  const object = await RELEASES.get(match.artifact_key)
  if (!object) {
    return Response.json({ error: "artifact missing" }, { status: 404 })
  }
  const headers = new Headers()
  headers.set("cache-control", "private, no-store")
  headers.set("content-type", "application/gzip")
  headers.set("accept-ranges", "bytes")
  if (typeof object.size === "number") {
    headers.set("content-length", String(object.size))
  }
  headers.set("x-artifact-version", match.version)
  if (match.artifact_sha256) {
    headers.set("etag", `"${match.artifact_sha256}"`)
    headers.set("x-artifact-sha256", match.artifact_sha256)
  }
  return new Response(object.body, { headers })
}
