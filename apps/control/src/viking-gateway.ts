import type { Db, User } from "@open-bot/db"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { randomToken } from "./passwords"
import { getTeamConfig, sharedVikingActive } from "./team"
import {
  accessibleVikingProjects,
  canWriteCompanySpace,
  type EffectiveProjectAccess,
  projectVirtualRoot,
  resolveThreadVikingProject,
} from "./viking-projects"
import {
  buildUpstreamHeaders,
  resolveSharedVikingUpstream,
  type SharedVikingUpstream,
  vikingEmployeeUserId,
} from "./viking-target"
import {
  COMPANY_ACCOUNT_ID,
  type GatewayPrincipal,
  rewritePayloadUris,
  rewriteUpstreamUriToVirtual,
  routeVikingUri,
} from "./viking-uri"

const MAX_FANOUT_CONCURRENCY = 4
export const MAX_FANOUT_PROJECTS = 16
const MAX_UPLOAD_TOKENS = 256
const MAX_TASK_ACCOUNTS = 512
const UPLOAD_TOKEN_TTL_MS = 10 * 60_000
const UPSTREAM_TIMEOUT_MS = 60_000
const ACTOR_PEER_RE = /^[A-Za-z0-9._-]{1,128}$/

type PendingUpload = {
  userId: string
  accountId: string
  projectSlug: string | null
  rawTo: string
  rawParent: string
  rewrittenTo: string
  rewrittenParent: string
  actorPeerId?: string
  description: string
  processingMode: string
  tags?: string[]
  tagMode: string
  expiresAt: number
}

const pendingUploads = new Map<string, PendingUpload>()
const taskAccounts = new Map<string, { accountId: string; userId: string }>()

function rememberTaskAccount(
  taskId: string,
  accountId: string,
  userId: string,
) {
  if (!taskId) return
  if (taskAccounts.size >= MAX_TASK_ACCOUNTS) {
    const oldest = taskAccounts.keys().next().value
    if (oldest) taskAccounts.delete(oldest)
  }
  taskAccounts.set(taskId, { accountId, userId })
}

function recordTaskFromBody(body: unknown, accountId: string, userId: string) {
  const inner = unwrap(body)
  if (isRecord(inner) && typeof inner.task_id === "string" && inner.task_id) {
    rememberTaskAccount(inner.task_id, accountId, userId)
  }
}

function pruneUploads() {
  const now = Date.now()
  for (const [token, entry] of pendingUploads) {
    if (entry.expiresAt <= now) pendingUploads.delete(token)
  }
  while (pendingUploads.size >= MAX_UPLOAD_TOKENS) {
    const oldest = pendingUploads.keys().next().value
    if (!oldest) break
    pendingUploads.delete(oldest)
  }
}

export function clearGatewayUploadTokens() {
  pendingUploads.clear()
}

export type GatewayContext = {
  db: Db
  user: User
  principal: GatewayPrincipal
  upstream: SharedVikingUpstream
  actorPeerId?: string
  activeProjectSlug?: string
  publicBaseUrl: string
  fetchImpl: typeof fetch
  hub?: EventHub
}

export type GatewayOptions = {
  fetchImpl?: typeof fetch
  resolveUpstream?: (db: Db) => Promise<SharedVikingUpstream>
  hub?: EventHub
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function extractToken(req: Request): string {
  const auth = req.headers.get("authorization") ?? ""
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim()
  return (req.headers.get("x-api-key") ?? "").trim()
}

function parseActorPeer(req: Request): string | undefined {
  const raw = req.headers.get("x-openviking-actor-peer")?.trim()
  if (!raw) return undefined
  if (!ACTOR_PEER_RE.test(raw)) {
    throw new HttpError(
      400,
      "invalid X-OpenViking-Actor-Peer header",
      "invalid_actor_peer",
    )
  }
  return raw
}

export function buildPrincipal(db: Db, user: User): GatewayPrincipal {
  const entries = accessibleVikingProjects(db, user, true)
  return {
    userId: user.id,
    vikingUserId: vikingEmployeeUserId(user.id),
    isAdmin: user.role === "admin",
    canWriteCompany: canWriteCompanySpace(db, user),
    projects: new Map(entries.map((entry) => [entry.project.slug, entry])),
  }
}

export async function authenticateGateway(
  req: Request,
  url: URL,
  db: Db,
  options: GatewayOptions = {},
): Promise<GatewayContext> {
  if (!sharedVikingActive(db)) {
    throw new HttpError(
      503,
      "Shared OpenViking is not enabled.",
      "shared_viking_disabled",
    )
  }
  const token = extractToken(req)
  if (!token) throw new HttpError(401, "unauthorized", "unauthorized")
  const userId = db.userIdByLlmToken(token)
  if (!userId) throw new HttpError(401, "unauthorized", "unauthorized")
  const user = db.userById(userId)
  if (!user || user.disabled) {
    throw new HttpError(403, "account disabled", "disabled")
  }
  const upstream = await (
    options.resolveUpstream ?? resolveSharedVikingUpstream
  )(db)
  const rawProject = req.headers.get("x-openviking-project")?.trim()
  return {
    db,
    user,
    principal: buildPrincipal(db, user),
    upstream,
    actorPeerId: parseActorPeer(req),
    activeProjectSlug: rawProject || undefined,
    publicBaseUrl: `${url.origin}/viking`,
    fetchImpl: options.fetchImpl ?? fetch,
    hub: options.hub,
  }
}

function upstreamRoleFor(
  principal: GatewayPrincipal,
  accountId: string,
  elevateCompanyAdmin = false,
): "user" | "admin" {
  if (accountId === COMPANY_ACCOUNT_ID) {
    return elevateCompanyAdmin &&
      (principal.isAdmin || principal.canWriteCompany)
      ? "admin"
      : "user"
  }
  if (principal.isAdmin) return "admin"
  for (const entry of principal.projects.values()) {
    if (entry.project.accountId === accountId) {
      return entry.canWrite ? "admin" : "user"
    }
  }
  return "user"
}

export async function callUpstream(
  ctx: GatewayContext,
  accountId: string,
  path: string,
  init?: RequestInit,
  options?: { elevateCompanyAdmin?: boolean },
): Promise<Response> {
  const identityHeaders = await buildUpstreamHeaders(
    ctx.upstream,
    {
      accountId,
      userId: ctx.principal.vikingUserId,
      role: upstreamRoleFor(
        ctx.principal,
        accountId,
        options?.elevateCompanyAdmin === true,
      ),
      actorPeerId: ctx.actorPeerId,
    },
    ctx.fetchImpl,
  )
  const headers = new Headers(init?.headers)
  for (const [k, v] of Object.entries(identityHeaders)) {
    headers.set(k, v)
  }
  return ctx.fetchImpl(`${ctx.upstream.baseUrl}${path}`, {
    ...init,
    headers,
    signal: init?.signal ?? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  })
}

async function callUpstreamJson(
  ctx: GatewayContext,
  accountId: string,
  path: string,
  init?: RequestInit,
  options?: { elevateCompanyAdmin?: boolean },
): Promise<{ status: number; ok: boolean; body: unknown }> {
  const res = await callUpstream(ctx, accountId, path, init, options)
  const body = await res.json().catch(() => null)
  return { status: res.status, ok: res.ok, body }
}

function unwrap(body: unknown): unknown {
  return isRecord(body) && "result" in body ? body.result : body
}

function okEnvelope(result: unknown, status = 200): Response {
  return Response.json({ status: "ok", result }, { status })
}

function errEnvelope(message: string, status = 400): Response {
  return Response.json({ status: "error", error: { message } }, { status })
}

async function runPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners = Array.from(
    { length: Math.min(limit, Math.max(1, items.length)) },
    async () => {
      while (true) {
        const index = nextIndex
        nextIndex += 1
        if (index >= items.length) return
        results[index] = await worker(items[index] as T)
      }
    },
  )
  await Promise.all(runners)
  return results
}

function activeProjectsOrdered(ctx: GatewayContext): EffectiveProjectAccess[] {
  const list = [...ctx.principal.projects.values()].filter(
    (entry) => entry.project.archivedAt === null,
  )
  list.sort((a, b) => {
    if (ctx.activeProjectSlug) {
      if (a.project.slug === ctx.activeProjectSlug) return -1
      if (b.project.slug === ctx.activeProjectSlug) return 1
    }
    return b.project.updatedAt - a.project.updatedAt
  })
  return list
}

function virtualRootEntries(principal: GatewayPrincipal) {
  return [
    {
      name: "resources",
      uri: "viking://resources",
      isDir: true,
      abstract: "Shared company and project resources",
    },
    {
      name: "agent",
      uri: "viking://agent",
      isDir: true,
      abstract: "Company shared agent skills",
    },
    {
      name: `user/${principal.vikingUserId}`,
      uri: `viking://user/${principal.vikingUserId}`,
      isDir: true,
      abstract: "Your private memories, sessions, resources, and skills",
    },
  ]
}

function projectDirEntries(principal: GatewayPrincipal) {
  return [...principal.projects.values()]
    .sort((a, b) => a.project.slug.localeCompare(b.project.slug))
    .map((entry) => ({
      name: entry.project.slug,
      uri: projectVirtualRoot(entry.project.slug),
      isDir: true,
      abstract:
        entry.project.description ||
        `${entry.project.name} (${entry.canWrite ? entry.role : "read-only"}${entry.project.archivedAt ? ", archived" : ""})`,
      role: entry.role,
      archived: entry.project.archivedAt !== null,
    }))
}

export type GatewaySearchHit = {
  uri: string
  score: number
  abstract?: string
  overview?: string
  level?: number
  context_type?: string
  [key: string]: unknown
}

export type GatewaySearchResult = {
  memories: GatewaySearchHit[]
  resources: GatewaySearchHit[]
  skills: GatewaySearchHit[]
  partial?: boolean
  omitted_projects?: number
}

function extractHits(raw: unknown): GatewaySearchResult {
  const inner = unwrap(raw)
  if (!isRecord(inner)) return { memories: [], resources: [], skills: [] }
  const toList = (value: unknown): GatewaySearchHit[] =>
    Array.isArray(value)
      ? value.filter((item): item is GatewaySearchHit => isRecord(item))
      : []
  return {
    memories: toList(inner.memories),
    resources: toList(inner.resources),
    skills: toList(inner.skills),
  }
}

function sortByScoreDesc(items: GatewaySearchHit[], limit: number) {
  return items
    .sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))
    .slice(0, limit)
}

export async function gatewayLs(
  ctx: GatewayContext,
  uri: string,
  queryParams: URLSearchParams,
): Promise<{ status: number; body: unknown }> {
  const routed = routeVikingUri(uri, "read", ctx.principal)
  if (routed.kind === "denied") {
    return {
      status: routed.status,
      body: { status: "error", error: { message: routed.error } },
    }
  }
  if (routed.kind === "virtual_root") {
    return {
      status: 200,
      body: { status: "ok", result: virtualRootEntries(ctx.principal) },
    }
  }
  if (routed.kind === "virtual_projects_root") {
    return {
      status: 200,
      body: { status: "ok", result: projectDirEntries(ctx.principal) },
    }
  }
  if (routed.kind === "virtual_resources_root") {
    const params = new URLSearchParams(queryParams)
    params.set("uri", "viking://resources")
    const res = await callUpstreamJson(
      ctx,
      COMPANY_ACCOUNT_ID,
      `/api/v1/fs/ls?${params.toString()}`,
    )
    if (!res.ok && res.status !== 404) {
      return { status: res.status, body: res.body }
    }
    const rawEntries =
      res.ok && Array.isArray(unwrap(res.body))
        ? (unwrap(res.body) as Record<string, unknown>[]).filter(
            (entry) => String(entry?.name ?? "").toLowerCase() !== "projects",
          )
        : []
    const projectsEntry = {
      name: "projects",
      uri: "viking://resources/projects",
      isDir: true,
      abstract: `Company projects (${ctx.principal.projects.size} accessible)`,
    }
    return {
      status: 200,
      body: { status: "ok", result: [projectsEntry, ...rawEntries] },
    }
  }
  const params = new URLSearchParams(queryParams)
  params.set("uri", routed.upstreamUri)
  const res = await callUpstreamJson(
    ctx,
    routed.accountId,
    `/api/v1/fs/ls?${params.toString()}`,
  )
  return {
    status: res.status,
    body: rewritePayloadUris(res.body, routed.projectSlug),
  }
}

export async function gatewayTree(
  ctx: GatewayContext,
  uri: string,
  queryParams: URLSearchParams,
): Promise<{ status: number; body: unknown }> {
  const routed = routeVikingUri(uri, "read", ctx.principal)
  if (routed.kind === "denied") {
    return {
      status: routed.status,
      body: { status: "error", error: { message: routed.error } },
    }
  }
  if (routed.kind === "virtual_root") {
    return {
      status: 200,
      body: { status: "ok", result: virtualRootEntries(ctx.principal) },
    }
  }
  if (routed.kind === "virtual_projects_root") {
    return {
      status: 200,
      body: { status: "ok", result: projectDirEntries(ctx.principal) },
    }
  }
  if (routed.kind === "virtual_resources_root") {
    const params = new URLSearchParams(queryParams)
    params.set("uri", "viking://resources")
    const res = await callUpstreamJson(
      ctx,
      COMPANY_ACCOUNT_ID,
      `/api/v1/fs/tree?${params.toString()}`,
    )
    if (!res.ok && res.status !== 404) {
      return { status: res.status, body: res.body }
    }
    const rawEntries =
      res.ok && Array.isArray(unwrap(res.body))
        ? (unwrap(res.body) as Record<string, unknown>[]).filter(
            (entry) => String(entry?.name ?? "").toLowerCase() !== "projects",
          )
        : []
    return {
      status: 200,
      body: {
        status: "ok",
        result: [
          {
            name: "projects",
            uri: "viking://resources/projects",
            isDir: true,
          },
          ...projectDirEntries(ctx.principal),
          ...rawEntries,
        ],
      },
    }
  }
  const params = new URLSearchParams(queryParams)
  params.set("uri", routed.upstreamUri)
  const res = await callUpstreamJson(
    ctx,
    routed.accountId,
    `/api/v1/fs/tree?${params.toString()}`,
  )
  return {
    status: res.status,
    body: rewritePayloadUris(res.body, routed.projectSlug),
  }
}

export async function gatewayRead(
  ctx: GatewayContext,
  uri: string,
  options: { offset?: number; limit?: number; raw?: boolean } = {},
): Promise<{ status: number; body: unknown }> {
  const routed = routeVikingUri(uri, "read", ctx.principal)
  if (routed.kind === "denied") {
    return {
      status: routed.status,
      body: { status: "error", error: { message: routed.error } },
    }
  }
  if (routed.kind !== "direct") {
    return {
      status: 400,
      body: {
        status: "error",
        error: { message: `${uri} is a directory; use list` },
      },
    }
  }
  const params = new URLSearchParams({ uri: routed.upstreamUri })
  if (options.offset !== undefined) params.set("offset", String(options.offset))
  if (options.limit !== undefined) params.set("limit", String(options.limit))
  if (options.raw) params.set("raw", "true")
  const res = await callUpstreamJson(
    ctx,
    routed.accountId,
    `/api/v1/content/read?${params.toString()}`,
  )
  return { status: res.status, body: res.body }
}

export async function gatewayWrite(
  ctx: GatewayContext,
  uri: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const routed = routeVikingUri(uri, "write", ctx.principal)
  if (routed.kind === "denied") {
    return {
      status: routed.status,
      body: { status: "error", error: { message: routed.error } },
    }
  }
  if (routed.kind !== "direct") {
    return {
      status: 403,
      body: { status: "error", error: { message: `cannot write to ${uri}` } },
    }
  }
  if (
    routed.accountId === COMPANY_ACCOUNT_ID &&
    (routed.upstreamUri === "viking://resources/projects" ||
      routed.upstreamUri.startsWith("viking://resources/projects/"))
  ) {
    return {
      status: 403,
      body: {
        status: "error",
        error: { message: "projects namespace is managed by open-bot" },
      },
    }
  }
  const res = await callUpstreamJson(
    ctx,
    routed.accountId,
    "/api/v1/content/write",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, uri: routed.upstreamUri }),
    },
  )
  return {
    status: res.status,
    body: rewritePayloadUris(res.body, routed.projectSlug),
  }
}

export async function gatewayDelete(
  ctx: GatewayContext,
  uri: string,
  recursive = false,
): Promise<{ status: number; body: unknown }> {
  const routed = routeVikingUri(uri, "delete", ctx.principal)
  if (routed.kind === "denied") {
    return {
      status: routed.status,
      body: { status: "error", error: { message: routed.error } },
    }
  }
  if (routed.kind !== "direct") {
    return {
      status: 403,
      body: { status: "error", error: { message: `cannot delete ${uri}` } },
    }
  }
  const params = new URLSearchParams({
    uri: routed.upstreamUri,
    recursive: recursive ? "true" : "false",
  })
  const res = await callUpstreamJson(
    ctx,
    routed.accountId,
    `/api/v1/fs?${params.toString()}`,
    { method: "DELETE" },
  )
  return {
    status: res.status,
    body: rewritePayloadUris(res.body, routed.projectSlug),
  }
}

export async function gatewaySearch(
  ctx: GatewayContext,
  endpointPath: "/api/v1/search/find" | "/api/v1/search/search",
  payload: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  if (
    payload.target_uri !== undefined &&
    payload.target_uri !== null &&
    typeof payload.target_uri !== "string"
  ) {
    return {
      status: 400,
      body: {
        status: "error",
        error: { message: "target_uri must be a string" },
      },
    }
  }
  const cleanPayload: Record<string, unknown> = { ...payload }
  if (typeof cleanPayload.image_url === "string" && cleanPayload.image_url) {
    if (cleanPayload.image_url.startsWith("viking://")) {
      const imgRoute = routeVikingUri(
        cleanPayload.image_url,
        "read",
        ctx.principal,
      )
      if (imgRoute.kind === "denied") {
        return {
          status: imgRoute.status,
          body: { status: "error", error: { message: imgRoute.error } },
        }
      }
      if (imgRoute.kind === "direct") {
        cleanPayload.image_url = imgRoute.upstreamUri
      }
    } else if (!/^https?:\/\//i.test(cleanPayload.image_url)) {
      return {
        status: 400,
        body: {
          status: "error",
          error: { message: "unsupported image_url scheme" },
        },
      }
    }
  }
  const rawTarget =
    typeof cleanPayload.target_uri === "string"
      ? cleanPayload.target_uri.trim()
      : ""
  const limit =
    typeof cleanPayload.limit === "number" &&
    Number.isFinite(cleanPayload.limit)
      ? Math.max(1, Math.min(100, Math.floor(cleanPayload.limit)))
      : 10

  let targetKind: "all" | "virtual_resources_root" | "virtual_projects_root" =
    "all"
  if (rawTarget) {
    const routed = routeVikingUri(rawTarget, "read", ctx.principal)
    if (routed.kind === "denied") {
      return {
        status: routed.status,
        body: { status: "error", error: { message: routed.error } },
      }
    }
    if (routed.kind === "direct") {
      const directPayload: Record<string, unknown> = {
        ...cleanPayload,
        target_uri: routed.upstreamUri,
      }
      const directEndpoint =
        routed.accountId !== COMPANY_ACCOUNT_ID && cleanPayload.session_id
          ? "/api/v1/search/find"
          : endpointPath
      if (routed.accountId !== COMPANY_ACCOUNT_ID) {
        delete directPayload.session_id
      }
      const res = await callUpstreamJson(
        ctx,
        routed.accountId,
        directEndpoint,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(directPayload),
        },
      )
      return {
        status: res.status,
        body: rewritePayloadUris(res.body, routed.projectSlug),
      }
    }
    if (routed.kind === "virtual_projects_root") {
      targetKind = "virtual_projects_root"
    } else if (routed.kind === "virtual_resources_root") {
      targetKind = "virtual_resources_root"
    }
  }

  const projectsOnly = targetKind === "virtual_projects_root"
  const active = activeProjectsOrdered(ctx)
  const selected = active.slice(0, MAX_FANOUT_PROJECTS)
  const omitted = Math.max(0, active.length - selected.length)

  type SearchTarget = {
    accountId: string
    targetUri: string
    projectSlug: string | null
  }
  const targets: SearchTarget[] = []
  if (!projectsOnly) {
    targets.push({
      accountId: COMPANY_ACCOUNT_ID,
      targetUri:
        targetKind === "virtual_resources_root" ? "viking://resources" : "",
      projectSlug: null,
    })
  }
  for (const entry of selected) {
    targets.push({
      accountId: entry.project.accountId,
      targetUri: "viking://resources",
      projectSlug: entry.project.slug,
    })
  }

  const responses = await runPool(
    targets,
    MAX_FANOUT_CONCURRENCY,
    async (t) => {
      const targetBody: Record<string, unknown> = {
        ...cleanPayload,
        target_uri: t.targetUri,
        limit,
      }
      const targetEndpoint =
        t.accountId !== COMPANY_ACCOUNT_ID && targetBody.session_id
          ? "/api/v1/search/find"
          : endpointPath
      if (t.accountId !== COMPANY_ACCOUNT_ID) {
        delete targetBody.session_id
      }
      const res = await callUpstreamJson(ctx, t.accountId, targetEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(targetBody),
      }).catch(() => ({ status: 502, ok: false, body: null }))
      if (!res.ok)
        return {
          ok: false as const,
          status: res.status,
          body: res.body,
          hits: null,
        }
      const rewritten = rewritePayloadUris(res.body, t.projectSlug)
      return {
        ok: true as const,
        status: res.status,
        body: rewritten,
        hits: extractHits(rewritten),
      }
    },
  )

  if (responses.length > 0 && responses.every((r) => !r.ok)) {
    const first = responses[0]
    return {
      status: first?.status ?? 502,
      body: first?.body ?? {
        status: "error",
        error: { message: "OpenViking search failed" },
      },
    }
  }

  const memories: GatewaySearchHit[] = []
  const resources: GatewaySearchHit[] = []
  const skills: GatewaySearchHit[] = []
  let hadPartialError = false

  for (const r of responses) {
    if (!r.ok || !r.hits) {
      hadPartialError = true
      continue
    }
    memories.push(...r.hits.memories)
    resources.push(...r.hits.resources)
    skills.push(...r.hits.skills)
  }

  const merged: GatewaySearchResult = {
    memories: sortByScoreDesc(memories, limit),
    resources: sortByScoreDesc(resources, limit),
    skills: sortByScoreDesc(skills, limit),
    ...(omitted > 0 || hadPartialError ? { partial: true } : {}),
    ...(omitted > 0 ? { omitted_projects: omitted } : {}),
  }
  return { status: 200, body: { status: "ok", result: merged } }
}

export async function gatewayRecall(
  ctx: GatewayContext,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  // Keep OpenCode thread session_id local to the gateway's project-bias
  // lookup instead of leaking it into upstream OpenViking's recall schema.
  const { session_id: rawSessionId, ...upstreamPayload } = payload
  const res = await callUpstreamJson(
    ctx,
    COMPANY_ACCOUNT_ID,
    "/api/v1/search/recall",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(upstreamPayload),
    },
  )
  if (!res.ok) return { status: res.status, body: res.body }

  const cfg = getTeamConfig(ctx.db).sharedViking
  const query = typeof payload.query === "string" ? payload.query.trim() : ""
  if (!query) {
    return { status: res.status, body: res.body }
  }
  const explicitProjectSlug =
    ctx.activeProjectSlug?.trim().toLowerCase() || undefined
  if (!cfg.autoRecallProjects && !explicitProjectSlug) {
    return { status: res.status, body: res.body }
  }

  const active = activeProjectsOrdered(ctx)
  const explicitSessionId =
    typeof rawSessionId === "string" ? rawSessionId.trim() : ""
  let preferredSlug = explicitProjectSlug
  if (!preferredSlug && explicitSessionId) {
    // An explicit session_id scopes recall strictly to that thread (its own
    // binding or its folder's project). When the thread has neither, never
    // hijack it with another thread's or folder's project.
    preferredSlug =
      resolveThreadVikingProject(ctx.db, ctx.user, explicitSessionId)?.project
        .slug ?? undefined
  } else if (
    !preferredSlug &&
    !explicitSessionId &&
    typeof ctx.db.userThreadVikingProjects === "function"
  ) {
    const bindings = ctx.db.userThreadVikingProjects(ctx.user.id)
    const boundIds = new Set(bindings.map((b) => b.projectId))
    const boundActive = active.find((p) => boundIds.has(p.project.id))
    if (boundActive) {
      preferredSlug = boundActive.project.slug
    } else if (
      typeof ctx.db.threadDirs === "function" &&
      typeof ctx.db.threadDirAssignments === "function"
    ) {
      const usedDirs = new Set(
        ctx.db.threadDirAssignments(ctx.user.id).map((a) => a.dirId),
      )
      const folderIds = new Set(
        ctx.db
          .threadDirs(ctx.user.id)
          .filter((d) => d.projectId && usedDirs.has(d.id))
          .map((d) => d.projectId as string),
      )
      const folderActive = active.find((p) => folderIds.has(p.project.id))
      if (folderActive) preferredSlug = folderActive.project.slug
    }
  }
  const explicitEntry = explicitProjectSlug
    ? ctx.principal.projects.get(explicitProjectSlug)
    : undefined
  const recallProjects = preferredSlug
    ? explicitEntry
      ? [explicitEntry]
      : active.filter((p) => p.project.slug === preferredSlug)
    : active.slice(0, 3)
  if (recallProjects.length === 0) {
    return { status: res.status, body: res.body }
  }

  const projectHits = await runPool(recallProjects, 3, async (entry) => {
    const found = await callUpstreamJson(
      ctx,
      entry.project.accountId,
      "/api/v1/search/find",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query,
          target_uri: "viking://resources",
          limit: 2,
          score_threshold: 0.55,
        }),
      },
    ).catch(() => null)
    if (!found?.ok) return [] as { slug: string; hit: GatewaySearchHit }[]
    const hits = extractHits(
      rewritePayloadUris(found.body, entry.project.slug),
    ).resources
    return hits.map((hit) => ({ slug: entry.project.slug, hit }))
  })

  const flat = projectHits
    .flat()
    .sort((a, b) => Number(b.hit.score ?? 0) - Number(a.hit.score ?? 0))
    .slice(0, 3)
  if (flat.length === 0) return { status: res.status, body: res.body }

  const lines = flat.map(({ slug, hit }) => {
    const abstract = String(hit.abstract ?? hit.overview ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 220)
    return `- [project:${slug} ${Math.round(Number(hit.score ?? 0) * 100)}%] ${hit.uri}: ${abstract}`
  })
  const block = `\n<company-project-context>\n${lines.join("\n")}\n</company-project-context>`

  const body = isRecord(res.body) ? { ...res.body } : res.body
  if (
    isRecord(body) &&
    isRecord(body.result) &&
    typeof body.result.rendered === "string"
  ) {
    const maxChars =
      typeof payload.max_chars === "number" && payload.max_chars > 0
        ? payload.max_chars
        : 6000
    const combined = `${body.result.rendered}${block}`.slice(0, maxChars)
    body.result = { ...body.result, rendered: combined }
  }
  return { status: res.status, body }
}

export async function gatewayGrepOrGlob(
  ctx: GatewayContext,
  kind: "grep" | "glob",
  payload: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const rawUri =
    typeof payload.uri === "string" ? payload.uri.trim() : "viking://"
  const routed = routeVikingUri(rawUri, "read", ctx.principal)
  if (routed.kind === "denied") {
    return {
      status: routed.status,
      body: { status: "error", error: { message: routed.error } },
    }
  }
  const path = kind === "grep" ? "/api/v1/search/grep" : "/api/v1/search/glob"
  const patterns: string[] =
    kind === "grep" && Array.isArray(payload.pattern)
      ? payload.pattern.map((p) => String(p)).filter((p) => p.length > 0)
      : [String(payload.pattern ?? "")]

  const runForTarget = async (
    accountId: string,
    uri: string,
    slug: string | null,
  ) => {
    if (patterns.length <= 1) {
      const res = await callUpstreamJson(ctx, accountId, path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...payload,
          uri,
          pattern: patterns[0] ?? "",
        }),
      })
      return {
        status: res.status,
        ok: res.ok,
        body: rewritePayloadUris(res.body, slug),
      }
    }
    const perPattern = await runPool(
      patterns,
      MAX_FANOUT_CONCURRENCY,
      async (pat) => {
        const res = await callUpstreamJson(ctx, accountId, path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...payload, uri, pattern: pat }),
        }).catch(() => null)
        if (!res?.ok) return []
        const unwrapped = unwrap(rewritePayloadUris(res.body, slug))
        if (Array.isArray(unwrapped)) return unwrapped
        if (isRecord(unwrapped) && Array.isArray(unwrapped.matches)) {
          return unwrapped.matches
        }
        return []
      },
    )
    const matches = perPattern.flat()
    return {
      status: 200,
      ok: true,
      body: { status: "ok", result: { matches, count: matches.length } },
    }
  }

  if (routed.kind === "direct") {
    const out = await runForTarget(
      routed.accountId,
      routed.upstreamUri,
      routed.projectSlug,
    )
    return { status: out.status, body: out.body }
  }

  const projectsOnly = routed.kind === "virtual_projects_root"
  const active = activeProjectsOrdered(ctx).slice(0, MAX_FANOUT_PROJECTS)
  const targets: { accountId: string; uri: string; slug: string | null }[] = []
  if (!projectsOnly) {
    targets.push({
      accountId: COMPANY_ACCOUNT_ID,
      uri:
        routed.kind === "virtual_resources_root"
          ? "viking://resources"
          : "viking://",
      slug: null,
    })
  }
  for (const entry of active) {
    targets.push({
      accountId: entry.project.accountId,
      uri: "viking://resources",
      slug: entry.project.slug,
    })
  }

  const results = await runPool(targets, MAX_FANOUT_CONCURRENCY, async (t) => {
    const res = await runForTarget(t.accountId, t.uri, t.slug).catch(() => null)
    if (!res?.ok) return []
    const unwrapped = unwrap(res.body)
    if (Array.isArray(unwrapped)) return unwrapped
    if (isRecord(unwrapped) && Array.isArray(unwrapped.matches))
      return unwrapped.matches
    return []
  })
  const merged = results.flat()
  return {
    status: 200,
    body: {
      status: "ok",
      result: { matches: merged, count: merged.length },
    },
  }
}

export async function gatewayRemember(
  ctx: GatewayContext,
  messages: { role: "user" | "assistant"; content: string }[],
  projectSlug?: string,
): Promise<{ status: number; body: unknown }> {
  if (projectSlug?.trim()) {
    const slug = projectSlug.trim().toLowerCase()
    const access = ctx.principal.projects.get(slug)
    if (!access) {
      return {
        status: 404,
        body: {
          status: "error",
          error: { message: `project not found or access denied: ${slug}` },
        },
      }
    }
    if (!access.canWrite) {
      return {
        status: 403,
        body: {
          status: "error",
          error: {
            message:
              access.project.archivedAt !== null
                ? `project "${slug}" is archived and read-only`
                : `read-only access to project "${slug}"`,
          },
        },
      }
    }
    const stamp = new Date().toISOString()
    const day = stamp.slice(0, 10)
    const id = randomToken().slice(0, 10)
    const targetUri = `viking://resources/memories/${day}-${id}.md`
    const markdown = [
      `# Project Memory (${slug})`,
      `- Author: ${ctx.user.email}`,
      `- Recorded: ${stamp}`,
      "",
      ...messages
        .filter((m) => m.content?.trim())
        .map((m) => `**${m.role}:** ${m.content.trim()}`),
      "",
    ].join("\n")
    const res = await callUpstreamJson(
      ctx,
      access.project.accountId,
      "/api/v1/content/write",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uri: targetUri,
          content: markdown,
          mode: "replace",
        }),
      },
    )
    if (!res.ok) return { status: res.status, body: res.body }
    return {
      status: 200,
      body: {
        status: "ok",
        result: {
          uri: rewriteUpstreamUriToVirtual(targetUri, slug),
          project: slug,
          storedMessages: messages.length,
        },
      },
    }
  }

  const sessionId = `mcp-store-${randomToken().slice(0, 12)}`
  const created = await callUpstreamJson(
    ctx,
    COMPANY_ACCOUNT_ID,
    "/api/v1/sessions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: sessionId }),
    },
  )
  if (!created.ok) return { status: created.status, body: created.body }
  for (const msg of messages) {
    if (!msg.content) continue
    const appended = await callUpstreamJson(
      ctx,
      COMPANY_ACCOUNT_ID,
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: msg.role, content: msg.content }),
      },
    )
    if (!appended.ok) return { status: appended.status, body: appended.body }
  }
  const committed = await callUpstreamJson(
    ctx,
    COMPANY_ACCOUNT_ID,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/commit`,
    { method: "POST" },
  )
  return { status: committed.status, body: committed.body }
}

export function resolveResourceWriteTarget(
  ctx: GatewayContext,
  rawTo: string,
  rawParent: string,
):
  | {
      ok: true
      accountId: string
      projectSlug: string | null
      to: string
      parent: string
    }
  | { ok: false; status: 400 | 403 | 404; error: string } {
  const to = rawTo.trim()
  const parent = rawParent.trim()
  if (to && parent) {
    return {
      ok: false,
      status: 400,
      error: "specify either to or parent, not both",
    }
  }
  if (!to && !parent) {
    return {
      ok: true,
      accountId: COMPANY_ACCOUNT_ID,
      projectSlug: null,
      to: "",
      parent: `viking://user/${ctx.principal.vikingUserId}/resources`,
    }
  }
  const target = to || parent
  const routed = routeVikingUri(target, "write", ctx.principal)
  if (routed.kind === "denied") {
    return { ok: false, status: routed.status, error: routed.error }
  }
  if (routed.kind !== "direct") {
    return {
      ok: false,
      status: 403,
      error: "cannot add resources directly to this virtual root",
    }
  }
  return {
    ok: true,
    accountId: routed.accountId,
    projectSlug: routed.projectSlug,
    to: to ? routed.upstreamUri : "",
    parent: parent ? routed.upstreamUri : "",
  }
}

export function issueGatewayUploadToken(
  ctx: GatewayContext,
  target: {
    accountId: string
    projectSlug: string | null
    rawTo?: string
    rawParent?: string
    to: string
    parent: string
    description: string
    processingMode: string
    tags?: string[]
    tagMode: string
  },
): { token: string; uploadUrl: string; expiresAt: number } {
  pruneUploads()
  const token = randomToken()
  const expiresAt = Date.now() + UPLOAD_TOKEN_TTL_MS
  pendingUploads.set(token, {
    userId: ctx.user.id,
    accountId: target.accountId,
    projectSlug: target.projectSlug,
    rawTo: target.rawTo ?? "",
    rawParent: target.rawParent ?? "",
    rewrittenTo: target.to,
    rewrittenParent: target.parent,
    actorPeerId: ctx.actorPeerId,
    description: target.description,
    processingMode: target.processingMode,
    tags: target.tags,
    tagMode: target.tagMode,
    expiresAt,
  })
  return {
    token,
    uploadUrl: `${ctx.publicBaseUrl}/api/v1/resources/temp_upload?token=${encodeURIComponent(token)}`,
    expiresAt,
  }
}

export async function gatewayAddResource(
  ctx: GatewayContext,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const target = resolveResourceWriteTarget(
    ctx,
    typeof payload.to === "string" ? payload.to : "",
    typeof payload.parent === "string" ? payload.parent : "",
  )
  if (!target.ok) {
    return {
      status: target.status,
      body: { status: "error", error: { message: target.error } },
    }
  }
  const body: Record<string, unknown> = { ...payload }
  if (target.to) body.to = target.to
  else delete body.to
  if (target.parent) body.parent = target.parent
  else delete body.parent
  const res = await callUpstreamJson(
    ctx,
    target.accountId,
    "/api/v1/resources",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  )
  if (res.ok) recordTaskFromBody(res.body, target.accountId, ctx.user.id)
  return {
    status: res.status,
    body: rewritePayloadUris(res.body, target.projectSlug),
  }
}

async function handleSignedTempUpload(
  req: Request,
  url: URL,
  db: Db,
  options: GatewayOptions,
): Promise<Response> {
  const token = url.searchParams.get("token")?.trim() ?? ""
  const entry = pendingUploads.get(token)
  if (!entry || entry.expiresAt <= Date.now()) {
    pendingUploads.delete(token)
    return errEnvelope("invalid or expired upload token", 401)
  }
  pendingUploads.delete(token)
  const user = db.userById(entry.userId)
  if (!user || user.disabled) {
    return errEnvelope("account disabled", 403)
  }
  if (!sharedVikingActive(db)) {
    return errEnvelope("shared OpenViking is not enabled", 503)
  }
  const principal = buildPrincipal(db, user)
  const upstream = await (
    options.resolveUpstream ?? resolveSharedVikingUpstream
  )(db)
  const ctx: GatewayContext = {
    db,
    user,
    principal,
    upstream,
    actorPeerId: entry.actorPeerId,
    publicBaseUrl: `${url.origin}/viking`,
    fetchImpl: options.fetchImpl ?? fetch,
  }
  const rechecked = resolveResourceWriteTarget(
    ctx,
    entry.rawTo,
    entry.rawParent,
  )
  if (!rechecked.ok) {
    return errEnvelope(rechecked.error, rechecked.status)
  }
  const contentType = req.headers.get("content-type")
  const uploadRes = await callUpstream(
    ctx,
    rechecked.accountId,
    "/api/v1/resources/temp_upload",
    {
      method: "POST",
      headers: contentType ? { "content-type": contentType } : undefined,
      body: req.body,
    },
  )
  const uploadJson = await uploadRes.json().catch(() => null)
  if (!uploadRes.ok) {
    return Response.json(
      uploadJson ?? { status: "error", error: { message: "upload failed" } },
      { status: uploadRes.status },
    )
  }
  const uploaded = unwrap(uploadJson)
  const tempFileId =
    isRecord(uploaded) && typeof uploaded.temp_file_id === "string"
      ? uploaded.temp_file_id
      : ""
  if (!tempFileId) {
    return okEnvelope(rewritePayloadUris(uploaded, rechecked.projectSlug))
  }
  const ingest = await callUpstreamJson(
    ctx,
    rechecked.accountId,
    "/api/v1/resources",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        temp_file_id: tempFileId,
        ...(rechecked.to ? { to: rechecked.to } : {}),
        ...(rechecked.parent ? { parent: rechecked.parent } : {}),
        ...(entry.description ? { reason: entry.description } : {}),
        processing_mode: entry.processingMode,
        ...(entry.tags ? { tags: entry.tags, tag_mode: entry.tagMode } : {}),
        wait: false,
      }),
    },
  )
  if (ingest.ok)
    recordTaskFromBody(ingest.body, rechecked.accountId, ctx.user.id)
  return Response.json(rewritePayloadUris(ingest.body, rechecked.projectSlug), {
    status: ingest.status,
  })
}

export async function gatewayListWatches(
  ctx: GatewayContext,
): Promise<{ status: number; body: unknown }> {
  const active = activeProjectsOrdered(ctx).slice(0, MAX_FANOUT_PROJECTS)
  const targets = [
    { accountId: COMPANY_ACCOUNT_ID, slug: null as string | null },
    ...active.map((entry) => ({
      accountId: entry.project.accountId,
      slug: entry.project.slug,
    })),
  ]
  const ownUserPrefix = `viking://user/${ctx.principal.vikingUserId}/`
  const lists = await runPool(targets, MAX_FANOUT_CONCURRENCY, async (t) => {
    const res = await callUpstreamJson(
      ctx,
      t.accountId,
      "/api/v1/watches",
    ).catch(() => null)
    if (!res?.ok) return []
    const raw = unwrap(rewritePayloadUris(res.body, t.slug))
    const items = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.tasks)
        ? raw.tasks
        : []
    if (t.accountId !== COMPANY_ACCOUNT_ID) return items
    return items.filter((item) => {
      if (!isRecord(item)) return true
      const uri = typeof item.to_uri === "string" ? item.to_uri : ""
      if (uri.startsWith("viking://user/") && !uri.startsWith(ownUserPrefix)) {
        return false
      }
      return true
    })
  })
  return { status: 200, body: { status: "ok", result: lists.flat() } }
}

export async function gatewayCancelWatch(
  ctx: GatewayContext,
  toUri: string,
): Promise<{ status: number; body: unknown }> {
  const routed = routeVikingUri(toUri, "write", ctx.principal)
  if (routed.kind === "denied") {
    return {
      status: routed.status,
      body: { status: "error", error: { message: routed.error } },
    }
  }
  if (routed.kind !== "direct") {
    return {
      status: 403,
      body: {
        status: "error",
        error: { message: `cannot cancel watch on ${toUri}` },
      },
    }
  }
  const params = new URLSearchParams({ to_uri: routed.upstreamUri })
  const elevateCompanyAdmin =
    routed.accountId === COMPANY_ACCOUNT_ID &&
    !routed.upstreamUri.startsWith("viking://user/")
  const res = await callUpstreamJson(
    ctx,
    routed.accountId,
    `/api/v1/watches?${params.toString()}`,
    { method: "DELETE" },
    { elevateCompanyAdmin },
  )
  return {
    status: res.status,
    body: rewritePayloadUris(res.body, routed.projectSlug),
  }
}

export async function handleVikingRestGateway(
  req: Request,
  url: URL,
  subpath: string,
  db: Db,
  options: GatewayOptions = {},
): Promise<Response> {
  if (
    subpath === "/api/v1/resources/temp_upload" &&
    req.method === "POST" &&
    url.searchParams.has("token")
  ) {
    return handleSignedTempUpload(req, url, db, options)
  }

  const ctx = await authenticateGateway(req, url, db, options)

  if (subpath === "/health" && req.method === "GET") {
    const res = await ctx.fetchImpl(`${ctx.upstream.baseUrl}/health`, {
      signal: AbortSignal.timeout(8_000),
    })
    return new Response(res.body, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") ?? "application/json",
      },
    })
  }

  if (
    subpath.startsWith("/api/v1/admin") ||
    subpath.startsWith("/api/v1/observer")
  ) {
    return errEnvelope("forbidden", 403)
  }

  if (subpath.startsWith("/api/v1/tasks")) {
    const taskIdMatch = /^\/api\/v1\/tasks\/([^/]+)/.exec(subpath)
    const taskId = taskIdMatch ? decodeURIComponent(taskIdMatch[1] ?? "") : ""
    const mapped = taskId ? taskAccounts.get(taskId) : undefined
    const primaryAccount =
      mapped && mapped.userId === ctx.user.id
        ? mapped.accountId
        : COMPANY_ACCOUNT_ID
    const hasBody = req.method !== "GET" && req.method !== "HEAD"
    const bodyText = hasBody ? await req.text() : undefined
    let res = await callUpstream(
      ctx,
      primaryAccount,
      `${subpath}${url.search}`,
      {
        method: req.method,
        headers: req.headers.get("content-type")
          ? { "content-type": req.headers.get("content-type") as string }
          : undefined,
        body: bodyText,
      },
    )
    if (res.status === 404 && taskId && req.method === "GET" && !mapped) {
      for (const entry of activeProjectsOrdered(ctx).slice(
        0,
        MAX_FANOUT_PROJECTS,
      )) {
        const probe = await callUpstream(
          ctx,
          entry.project.accountId,
          `${subpath}${url.search}`,
        )
        if (probe.ok) {
          rememberTaskAccount(taskId, entry.project.accountId, ctx.user.id)
          res = probe
          break
        }
      }
    }
    return new Response(res.body, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") ?? "application/json",
      },
    })
  }

  if (
    subpath.startsWith("/api/v1/sessions") ||
    subpath === "/api/v1/system/status" ||
    subpath.startsWith("/api/v1/privacy")
  ) {
    const hasBody = req.method !== "GET" && req.method !== "HEAD"
    const res = await callUpstream(
      ctx,
      COMPANY_ACCOUNT_ID,
      `${subpath}${url.search}`,
      {
        method: req.method,
        headers: req.headers.get("content-type")
          ? { "content-type": req.headers.get("content-type") as string }
          : undefined,
        body: hasBody ? req.body : undefined,
      },
    )
    return new Response(res.body, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") ?? "application/json",
      },
    })
  }

  if (subpath === "/api/v1/fs/ls" && req.method === "GET") {
    const uri = url.searchParams.get("uri") ?? "viking://"
    const out = await gatewayLs(ctx, uri, url.searchParams)
    return Response.json(out.body, { status: out.status })
  }

  if (subpath === "/api/v1/fs/tree" && req.method === "GET") {
    const uri = url.searchParams.get("uri") ?? "viking://"
    const out = await gatewayTree(ctx, uri, url.searchParams)
    return Response.json(out.body, { status: out.status })
  }

  if (
    (subpath === "/api/v1/fs/stat" || subpath === "/api/v1/fs/attrs") &&
    req.method === "GET"
  ) {
    const uri = url.searchParams.get("uri") ?? "viking://"
    const routed = routeVikingUri(uri, "read", ctx.principal)
    if (routed.kind === "denied")
      return errEnvelope(routed.error, routed.status)
    if (routed.kind !== "direct") {
      return okEnvelope({ uri, isDir: true })
    }
    const params = new URLSearchParams(url.searchParams)
    params.set("uri", routed.upstreamUri)
    const res = await callUpstreamJson(
      ctx,
      routed.accountId,
      `${subpath}?${params.toString()}`,
    )
    return Response.json(rewritePayloadUris(res.body, routed.projectSlug), {
      status: res.status,
    })
  }

  if (subpath === "/api/v1/fs/mkdir" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const uri = String(body.uri ?? "")
    const routed = routeVikingUri(uri, "write", ctx.principal)
    if (routed.kind === "denied")
      return errEnvelope(routed.error, routed.status)
    if (routed.kind !== "direct")
      return errEnvelope(`cannot mkdir at ${uri}`, 403)
    const res = await callUpstreamJson(
      ctx,
      routed.accountId,
      "/api/v1/fs/mkdir",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, uri: routed.upstreamUri }),
      },
    )
    return Response.json(rewritePayloadUris(res.body, routed.projectSlug), {
      status: res.status,
    })
  }

  if (subpath === "/api/v1/fs" && req.method === "DELETE") {
    const uri = url.searchParams.get("uri") ?? ""
    const recursive = url.searchParams.get("recursive") === "true"
    const out = await gatewayDelete(ctx, uri, recursive)
    return Response.json(out.body, { status: out.status })
  }

  if (subpath === "/api/v1/fs/mv" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const fromUri = String(body.from_uri ?? body.source ?? "")
    const toUri = String(body.to_uri ?? body.target ?? "")
    const src = routeVikingUri(fromUri, "delete", ctx.principal)
    if (src.kind === "denied") return errEnvelope(src.error, src.status)
    const dst = routeVikingUri(toUri, "write", ctx.principal)
    if (dst.kind === "denied") return errEnvelope(dst.error, dst.status)
    if (src.kind !== "direct" || dst.kind !== "direct") {
      return errEnvelope("cannot move virtual root directories", 403)
    }
    if (src.accountId !== dst.accountId) {
      return errEnvelope(
        "moving files across different projects or company/personal spaces is not supported",
        400,
      )
    }
    const res = await callUpstreamJson(ctx, src.accountId, "/api/v1/fs/mv", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...body,
        from_uri: src.upstreamUri,
        to_uri: dst.upstreamUri,
      }),
    })
    return Response.json(rewritePayloadUris(res.body, dst.projectSlug), {
      status: res.status,
    })
  }

  if (
    (subpath === "/api/v1/content/read" ||
      subpath === "/api/v1/content/abstract" ||
      subpath === "/api/v1/content/overview" ||
      subpath === "/api/v1/content/download") &&
    req.method === "GET"
  ) {
    const uri = url.searchParams.get("uri") ?? ""
    const routed = routeVikingUri(uri, "read", ctx.principal)
    if (routed.kind === "denied")
      return errEnvelope(routed.error, routed.status)
    if (routed.kind !== "direct")
      return errEnvelope(`${uri} is a virtual directory`, 400)
    const params = new URLSearchParams(url.searchParams)
    params.set("uri", routed.upstreamUri)
    const res = await callUpstream(
      ctx,
      routed.accountId,
      `${subpath}?${params.toString()}`,
    )
    return new Response(res.body, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") ?? "application/json",
      },
    })
  }

  if (subpath === "/api/v1/content/write" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const out = await gatewayWrite(ctx, String(body.uri ?? ""), body)
    return Response.json(out.body, { status: out.status })
  }

  if (subpath === "/api/v1/content/set_tags" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const routed = routeVikingUri(
      String(body.uri ?? ""),
      "write",
      ctx.principal,
    )
    if (routed.kind === "denied")
      return errEnvelope(routed.error, routed.status)
    if (routed.kind !== "direct")
      return errEnvelope("cannot tag virtual root", 403)
    const res = await callUpstreamJson(
      ctx,
      routed.accountId,
      "/api/v1/content/set_tags",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, uri: routed.upstreamUri }),
      },
    )
    return Response.json(rewritePayloadUris(res.body, routed.projectSlug), {
      status: res.status,
    })
  }

  if (subpath === "/api/v1/content/reindex" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const routed = routeVikingUri(
      String(body.uri ?? ""),
      "write",
      ctx.principal,
    )
    if (routed.kind === "denied")
      return errEnvelope(routed.error, routed.status)
    if (routed.kind !== "direct")
      return errEnvelope("cannot reindex virtual root", 403)
    const res = await callUpstreamJson(
      ctx,
      routed.accountId,
      "/api/v1/content/reindex",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, uri: routed.upstreamUri }),
      },
    )
    return Response.json(rewritePayloadUris(res.body, routed.projectSlug), {
      status: res.status,
    })
  }

  if (
    (subpath === "/api/v1/search/find" ||
      subpath === "/api/v1/search/search") &&
    req.method === "POST"
  ) {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const out = await gatewaySearch(ctx, subpath, body)
    return Response.json(out.body, { status: out.status })
  }

  if (subpath === "/api/v1/search/recall" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const out = await gatewayRecall(ctx, body)
    return Response.json(out.body, { status: out.status })
  }

  if (
    (subpath === "/api/v1/search/grep" || subpath === "/api/v1/search/glob") &&
    req.method === "POST"
  ) {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const out = await gatewayGrepOrGlob(
      ctx,
      subpath.endsWith("/grep") ? "grep" : "glob",
      body,
    )
    return Response.json(out.body, { status: out.status })
  }

  if (subpath === "/api/v1/resources" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const out = await gatewayAddResource(ctx, body)
    return Response.json(out.body, { status: out.status })
  }

  if (subpath === "/api/v1/resources/temp_upload" && req.method === "POST") {
    let targetAccount = COMPANY_ACCOUNT_ID
    const requestedProject = url.searchParams
      .get("project")
      ?.trim()
      .toLowerCase()
    if (requestedProject) {
      const access = ctx.principal.projects.get(requestedProject)
      if (!access) return errEnvelope("project not found or access denied", 404)
      if (!access.canWrite)
        return errEnvelope("read-only access to project", 403)
      targetAccount = access.project.accountId
    }
    const contentType = req.headers.get("content-type")
    const res = await callUpstream(
      ctx,
      targetAccount,
      "/api/v1/resources/temp_upload",
      {
        method: "POST",
        headers: contentType ? { "content-type": contentType } : undefined,
        body: req.body,
      },
    )
    return new Response(res.body, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") ?? "application/json",
      },
    })
  }

  if (subpath === "/api/v1/watches" && req.method === "GET") {
    const out = await gatewayListWatches(ctx)
    return Response.json(out.body, { status: out.status })
  }

  if (subpath === "/api/v1/watches" && req.method === "DELETE") {
    const toUri = url.searchParams.get("to_uri") ?? ""
    const out = await gatewayCancelWatch(ctx, toUri)
    return Response.json(out.body, { status: out.status })
  }

  if (subpath === "/api/v1/skills" || subpath.startsWith("/api/v1/skills/")) {
    return handleGatewaySkills(ctx, req, url, subpath)
  }

  return errEnvelope(`unsupported OpenViking gateway route: ${subpath}`, 404)
}

async function handleGatewaySkills(
  ctx: GatewayContext,
  req: Request,
  url: URL,
  subpath: string,
): Promise<Response> {
  const isMutation =
    req.method === "POST" || req.method === "PUT" || req.method === "DELETE"
  const isReadOnlyPost =
    subpath === "/api/v1/skills/find" || subpath === "/api/v1/skills/validate"
  const personalRoot = `viking://user/${ctx.principal.vikingUserId}/skills`

  if (isMutation && !isReadOnlyPost) {
    let body: Record<string, unknown> | null = null
    let rawTarget = url.searchParams.get("target_uri") ?? ""
    if (req.method === "POST" || req.method === "PUT") {
      body = (await req.json().catch(() => ({}))) as Record<string, unknown>
      if (typeof body.target_uri === "string") rawTarget = body.target_uri
    }
    const targetUri = rawTarget.trim()
    let targetAccount = COMPANY_ACCOUNT_ID
    let effectiveTarget = personalRoot

    if (targetUri) {
      const routed = routeVikingUri(
        targetUri,
        req.method === "DELETE" ? "delete" : "write",
        ctx.principal,
      )
      if (routed.kind === "denied") {
        return errEnvelope(routed.error, routed.status)
      }
      if (routed.kind !== "direct") {
        return errEnvelope("unsupported skill target_uri", 400)
      }
      targetAccount = routed.accountId
      effectiveTarget =
        routed.upstreamUri === "viking://agent/skills" ||
        routed.upstreamUri.startsWith("viking://agent/skills/")
          ? "viking://agent/skills"
          : personalRoot
    }

    const skillNameMatch = /^\/api\/v1\/skills\/([^/]+)$/.exec(subpath)
    if (
      skillNameMatch &&
      (req.method === "PUT" || req.method === "DELETE") &&
      effectiveTarget === personalRoot
    ) {
      const skillName = decodeURIComponent(skillNameMatch[1] ?? "")
      const stat = await callUpstreamJson(
        ctx,
        COMPANY_ACCOUNT_ID,
        `/api/v1/fs/stat?uri=${encodeURIComponent(`${personalRoot}/${skillName}`)}`,
      )
      if (!stat.ok) {
        return errEnvelope(`personal skill not found: ${skillName}`, 404)
      }
    }

    const query = new URLSearchParams(url.search)
    if (body) {
      body.target_uri = effectiveTarget
    } else {
      query.set("target_uri", effectiveTarget)
    }
    const qs = query.toString()
    const res = await callUpstream(
      ctx,
      targetAccount,
      `${subpath}${qs ? `?${qs}` : ""}`,
      {
        method: req.method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      },
      {
        elevateCompanyAdmin:
          targetAccount === COMPANY_ACCOUNT_ID &&
          effectiveTarget === "viking://agent/skills",
      },
    )
    return new Response(res.body, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") ?? "application/json",
      },
    })
  }

  const hasBody = req.method === "POST"
  const res = await callUpstream(
    ctx,
    COMPANY_ACCOUNT_ID,
    `${subpath}${url.search}`,
    {
      method: req.method,
      headers: hasBody ? { "content-type": "application/json" } : undefined,
      body: hasBody ? req.body : undefined,
    },
  )
  return new Response(res.body, {
    status: res.status,
    headers: {
      "content-type": res.headers.get("content-type") ?? "application/json",
    },
  })
}
