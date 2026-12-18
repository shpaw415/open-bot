import type { Db, User } from "@open-bot/db"
import {
  type PluginStackManifest,
  STACK_ID_PATTERN,
  validatePluginStackManifest,
} from "@open-bot/plugin-kit"
import { csrfErrorForCookieMutation } from "./backup-api"
import { DEFAULT_JSON_BODY_MAX, readBoundedJson } from "./body-limit"
import { HttpError } from "./http-error"
import {
  discoverStackTourTargets,
  getStackReceipt,
  type HubLike,
  previewStackInstall,
  publicStackReceipt,
  readInstalledStacks,
  readSavedStacks,
  runStackInstall,
  type SavedStack,
  type StackDeps,
  stackDriftStatus,
  uninstallStack,
  validateStackWithResolution,
  writeSavedStacks,
} from "./plugin-stack-install"
import {
  expectedDashboardOrigin,
  marketplace,
  marketplaceConfigured,
  userMarketKey,
} from "./plugins"

const STACK_BODY_MAX = 256 * 1024

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function checkCookieCsrf(
  req: Request,
  url: URL,
  db: Db,
  agent: boolean,
): Response | null {
  if (agent) return null
  const hasBrowserOriginSignal =
    req.headers.has("cookie") ||
    req.headers.has("origin") ||
    req.headers.has("referer") ||
    req.headers.has("sec-fetch-site")
  if (!hasBrowserOriginSignal) return null
  const err = csrfErrorForCookieMutation(
    req,
    url,
    expectedDashboardOrigin(req, url, db),
  )
  return err ? json({ error: err, code: "csrf_rejected" }, 403) : null
}

async function readJsonObject(
  req: Request,
  maxBytes: number,
  allowEmpty = false,
): Promise<Record<string, unknown>> {
  let raw: unknown
  try {
    raw = await readBoundedJson(req, maxBytes)
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (allowEmpty) return {}
    throw new HttpError(400, "invalid json", "invalid_json")
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "invalid json", "invalid_json")
  }
  return raw as Record<string, unknown>
}

function marketStackSearchParams(raw: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams()
  const q = raw.get("q")?.trim().slice(0, 120)
  if (q) out.set("q", q)
  const category = raw.get("category")?.trim().slice(0, 32)
  if (category) out.set("category", category)
  const pluginId = raw.get("pluginId")?.trim().slice(0, 64)
  if (pluginId) out.set("pluginId", pluginId)
  if (raw.get("hasTour") === "1") out.set("hasTour", "1")
  const sort = raw.get("sort")
  if (sort === "popular" || sort === "new" || sort === "name") {
    out.set("sort", sort)
  }
  const limit = Number.parseInt(raw.get("limit") ?? "", 10)
  if (Number.isFinite(limit) && limit > 0) {
    out.set("limit", String(Math.min(limit, 100)))
  }
  const offset = Number.parseInt(raw.get("offset") ?? "", 10)
  if (Number.isFinite(offset) && offset >= 0) {
    out.set("offset", String(Math.min(offset, 10_000)))
  }
  return out
}

async function fetchMarketplaceStackDetail(
  db: Db,
  userId: string,
  stackId: string,
  version: string | undefined,
  deps: StackDeps,
) {
  if (!STACK_ID_PATTERN.test(stackId)) {
    throw new HttpError(400, "invalid stack id", "invalid_stack_id")
  }
  const callMarket = deps.marketplaceCall ?? marketplace
  if (!deps.marketplaceCall && !marketplaceConfigured(db)) {
    throw new HttpError(
      503,
      "marketplace is not configured",
      "marketplace_unconfigured",
    )
  }
  const suffix = version ? `?version=${encodeURIComponent(version)}` : ""
  const res = await callMarket(
    db,
    `/api/stacks/${encodeURIComponent(stackId)}${suffix}`,
    {},
    userMarketKey(db, userId) ?? undefined,
  )
  const body = (await res.json().catch(() => ({}))) as {
    manifest?: PluginStackManifest
    error?: string
    code?: string
  }
  if (!res.ok || !body?.manifest) {
    throw new HttpError(
      res.status === 404 ? 404 : res.status === 503 ? 503 : 502,
      body?.error ?? "stack not found on marketplace",
      body?.code ?? "marketplace_stack_error",
    )
  }
  return body
}

async function resolveStackInput(
  db: Db,
  userId: string,
  body: Record<string, unknown>,
  deps: StackDeps,
): Promise<{
  stack: PluginStackManifest
  source: "local" | "marketplace" | "imported"
}> {
  if (body.manifest !== undefined) {
    const parsed = validatePluginStackManifest(body.manifest)
    if (!parsed.ok) {
      throw new HttpError(
        400,
        parsed.issues.map((i) => `${i.path || "stack"}: ${i.message}`).join("; "),
        "invalid_stack",
      )
    }
    return { stack: parsed.stack, source: "imported" }
  }
  const stackId = String(body.stackId ?? body.id ?? "").trim()
  if (!stackId || !STACK_ID_PATTERN.test(stackId)) {
    throw new HttpError(400, "stackId or manifest is required", "invalid_stack_id")
  }
  const requestedSource = String(body.source ?? "").trim()
  const version =
    typeof body.version === "string" && body.version.trim()
      ? body.version.trim()
      : undefined
  if (requestedSource === "marketplace" || requestedSource === "market") {
    const detail = await fetchMarketplaceStackDetail(
      db,
      userId,
      stackId,
      version,
      deps,
    )
    const parsed = validatePluginStackManifest(detail.manifest)
    if (!parsed.ok) {
      throw new HttpError(
        502,
        "marketplace returned invalid stack manifest",
        "invalid_stack",
      )
    }
    return { stack: parsed.stack, source: "marketplace" }
  }
  if (requestedSource === "installed") {
    const installed = readInstalledStacks(db, userId).find(
      (s) => s.id === stackId,
    )
    if (!installed) {
      throw new HttpError(
        404,
        `installed stack "${stackId}" not found`,
        "stack_not_found",
      )
    }
    return { stack: installed.manifest, source: installed.source }
  }
  const saved = readSavedStacks(db, userId).find((s) => s.id === stackId)
  if (saved) return { stack: saved.manifest, source: "local" }
  const installed = readInstalledStacks(db, userId).find((s) => s.id === stackId)
  if (installed) return { stack: installed.manifest, source: installed.source }
  if (!requestedSource) {
    const detail = await fetchMarketplaceStackDetail(
      db,
      userId,
      stackId,
      version,
      deps,
    )
    const parsed = validatePluginStackManifest(detail.manifest)
    if (!parsed.ok) {
      throw new HttpError(
        502,
        "marketplace returned invalid stack manifest",
        "invalid_stack",
      )
    }
    return { stack: parsed.stack, source: "marketplace" }
  }
  throw new HttpError(404, `stack "${stackId}" not found`, "stack_not_found")
}

export function isPluginStacksPath(pathname: string): boolean {
  return (
    pathname === "/api/plugin-stacks" ||
    pathname.startsWith("/api/plugin-stacks/")
  )
}

export function handlePluginStacks(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: HubLike,
  holdOpen?: () => void,
  agent = false,
  deps: StackDeps = {},
): Promise<Response> | Response | null {
  const path = url.pathname
  if (!isPluginStacksPath(path)) return null

  const keepAlive = () => {
    try {
      holdOpen?.()
    } catch {}
  }

  // --- Read-only GET routes (all positioned before CSRF guard) ---

  if (path === "/api/plugin-stacks" && req.method === "GET") {
    const authored = readSavedStacks(db, user.id)
    const installed = readInstalledStacks(db, user.id).map((s) => ({
      ...s,
      drift: stackDriftStatus(db, user.id, s),
    }))
    return json({
      authored,
      installed,
      marketplaceConfigured:
        Boolean(deps.marketplaceCall) || marketplaceConfigured(db),
    })
  }

  if (path === "/api/plugin-stacks/tour-targets" && req.method === "GET") {
    keepAlive()
    const rawPlugins = [
      ...url.searchParams.getAll("plugin"),
      ...(url.searchParams.get("plugins") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ]
    if (rawPlugins.length === 0) {
      return json(
        { error: "provide at least one plugin id via ?plugins=a,b" },
        400,
      )
    }
    return discoverStackTourTargets(db, user.id, rawPlugins, deps).then((data) =>
      json(data),
    )
  }

  if (path === "/api/plugin-stacks/market" && req.method === "GET") {
    const callMarket = deps.marketplaceCall ?? marketplace
    if (!deps.marketplaceCall && !marketplaceConfigured(db)) {
      return json({
        stacks: [],
        total: 0,
        facets: [],
        marketplaceConfigured: false,
      })
    }
    keepAlive()
    const qs = marketStackSearchParams(url.searchParams).toString()
    return callMarket(
      db,
      `/api/stacks${qs ? `?${qs}` : ""}`,
      {},
      userMarketKey(db, user.id) ?? undefined,
    )
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as Record<
          string,
          unknown
        >
        if (!res.ok) {
          if (res.status === 503 && body.code === "migration_missing") {
            return json({
              stacks: [],
              total: 0,
              facets: [],
              unavailable: "Marketplace stacks migration not yet applied",
            })
          }
          return json(
            {
              error: body.error ?? "marketplace stacks lookup failed",
              ...(body.code ? { code: body.code } : {}),
            },
            res.status >= 400 && res.status < 600 ? res.status : 502,
          )
        }
        return json(body)
      })
      .catch((err) => {
        if (err instanceof HttpError) {
          if (err.status === 503 && err.code === "migration_missing") {
            return json({
              stacks: [],
              total: 0,
              facets: [],
              unavailable: "Marketplace stacks migration not yet applied",
            })
          }
          return json({ error: err.message, code: err.code }, err.status)
        }
        return json(
          { error: err instanceof Error ? err.message : "marketplace error" },
          502,
        )
      })
  }

  const marketDetailMatch = /^\/api\/plugin-stacks\/market\/([^/]+)$/.exec(path)
  if (marketDetailMatch && req.method === "GET") {
    const id = safeDecode(marketDetailMatch[1]!)
    if (!id || !STACK_ID_PATTERN.test(id)) {
      return json({ error: "invalid stack id" }, 400)
    }
    keepAlive()
    const version = url.searchParams.get("version") ?? undefined
    return fetchMarketplaceStackDetail(db, user.id, id, version, deps)
      .then((detail) => json(detail))
      .catch((err) => {
        if (err instanceof HttpError) {
          return json({ error: err.message, code: err.code }, err.status)
        }
        return json(
          { error: err instanceof Error ? err.message : "marketplace error" },
          502,
        )
      })
  }

  const receiptMatch = /^\/api\/plugin-stacks\/install-status\/([^/]+)$/.exec(
    path,
  )
  if (receiptMatch && req.method === "GET") {
    const opId = safeDecode(receiptMatch[1]!)
    if (!opId) return json({ error: "invalid operation id" }, 400)
    const receipt = getStackReceipt(db, user.id, opId)
    if (!receipt) {
      return json(
        { error: "stack install receipt not found", code: "receipt_missing" },
        404,
      )
    }
    return json(
      { operation: publicStackReceipt(receipt) },
      receipt.state === "running" ? 202 : 200,
    )
  }

  const itemMatch =
    /^\/api\/plugin-stacks\/([^/]+)(?:\/(export|publish|uninstall))?$/.exec(path)
  if (itemMatch && req.method === "GET") {
    const stackId = safeDecode(itemMatch[1]!)
    const action = itemMatch[2] ?? ""
    if (!stackId || !STACK_ID_PATTERN.test(stackId)) {
      return json({ error: "invalid stack id" }, 400)
    }
    const saved = readSavedStacks(db, user.id).find((s) => s.id === stackId)
    const installed = readInstalledStacks(db, user.id).find(
      (s) => s.id === stackId,
    )
    if (!action) {
      if (!saved && !installed) {
        return json({ error: `stack "${stackId}" not found` }, 404)
      }
      return json({
        authored: saved ?? null,
        installed: installed
          ? { ...installed, drift: stackDriftStatus(db, user.id, installed) }
          : null,
      })
    }
    if (action === "export") {
      const manifest = saved?.manifest ?? installed?.manifest
      if (!manifest) return json({ error: `stack "${stackId}" not found` }, 404)
      return json(manifest)
    }
  }

  // --- Mutations below enforce same-origin CSRF for browser cookie requests ---
  const csrf = checkCookieCsrf(req, url, db, agent)
  if (csrf) return csrf

  if (path === "/api/plugin-stacks/validate" && req.method === "POST") {
    keepAlive()
    return readJsonObject(req, STACK_BODY_MAX)
      .then(async (body) => {
        const parsed = validatePluginStackManifest(body.manifest ?? body)
        if (!parsed.ok) {
          return json(
            {
              ok: false,
              error: "invalid stack manifest",
              issues: parsed.issues,
            },
            400,
          )
        }
        if (body.offline === true) {
          return json({ ok: true, stack: parsed.stack, issues: [] })
        }
        const semantic = await validateStackWithResolution(
          db,
          user.id,
          parsed.stack,
          deps,
        )
        if (!semantic.ok) {
          return json(
            {
              ok: false,
              error: "stack validation failed",
              issues: semantic.issues,
            },
            400,
          )
        }
        return json({
          ok: true,
          stack: parsed.stack,
          tours: semantic.tours,
          issues: [],
        })
      })
      .catch((err) => {
        if (err instanceof HttpError)
          return json({ error: err.message, code: err.code }, err.status)
        return json(
          { error: err instanceof Error ? err.message : "validation failed" },
          500,
        )
      })
  }

  if (
    (path === "/api/plugin-stacks" || path === "/api/plugin-stacks/import") &&
    req.method === "POST"
  ) {
    keepAlive()
    const isImport = path.endsWith("/import")
    return readJsonObject(req, STACK_BODY_MAX)
      .then(async (body) => {
        const raw = body.manifest ?? body
        const parsed = validatePluginStackManifest(raw)
        if (!parsed.ok) {
          return json(
            { error: "invalid stack manifest", issues: parsed.issues },
            400,
          )
        }
        if (body.skipResolution !== true) {
          const semantic = await validateStackWithResolution(
            db,
            user.id,
            parsed.stack,
            deps,
          )
          if (!semantic.ok) {
            return json(
              { error: "stack validation failed", issues: semantic.issues },
              400,
            )
          }
        }
        const existing = readSavedStacks(db, user.id)
        const prev = existing.find((s) => s.id === parsed.stack.id)
        if (prev && !isImport && body.overwrite !== true) {
          return json(
            {
              error: `stack "${parsed.stack.id}" already exists — use PUT /api/plugin-stacks/${parsed.stack.id} to update`,
              code: "stack_exists",
            },
            409,
          )
        }
        const now = Date.now()
        const saved: SavedStack = {
          id: parsed.stack.id,
          manifest: parsed.stack,
          source: isImport ? "imported" : "authored",
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
          ...(prev?.publishedVersion
            ? { publishedVersion: prev.publishedVersion }
            : {}),
        }
        writeSavedStacks(db, user.id, [
          ...existing.filter((s) => s.id !== saved.id),
          saved,
        ])
        hub.emit(user.id, { type: "plugins.changed" })
        return json({ stack: saved }, prev ? 200 : 201)
      })
      .catch((err) => {
        if (err instanceof HttpError)
          return json({ error: err.message, code: err.code }, err.status)
        return json(
          { error: err instanceof Error ? err.message : "save failed" },
          500,
        )
      })
  }

  if (path === "/api/plugin-stacks/preview" && req.method === "POST") {
    keepAlive()
    return readJsonObject(req, STACK_BODY_MAX)
      .then(async (body) => {
        const { stack, source } = await resolveStackInput(
          db,
          user.id,
          body,
          deps,
        )
        const { preview } = await previewStackInstall(db, user, stack, deps)
        return json({ source, preview })
      })
      .catch((err) => {
        if (err instanceof HttpError) {
          return json({ error: err.message, code: err.code }, err.status)
        }
        return json(
          { error: err instanceof Error ? err.message : "preview failed" },
          400,
        )
      })
  }

  if (path === "/api/plugin-stacks/install" && req.method === "POST") {
    keepAlive()
    return readJsonObject(req, STACK_BODY_MAX)
      .then(async (body) => {
        const { stack, source } = await resolveStackInput(
          db,
          user.id,
          body,
          deps,
        )
        const operationId =
          typeof body.operationId === "string" && body.operationId.trim()
            ? body.operationId.trim()
            : crypto.randomUUID()
        const stackReviewDigest = String(body.stackReviewDigest ?? "").trim()
        if (!/^[a-f0-9]{64}$/.test(stackReviewDigest)) {
          return json(
            {
              error:
                "stackReviewDigest is required — run POST /api/plugin-stacks/preview first",
              code: "stack_review_required",
            },
            409,
          )
        }
        const excludePlugins = Array.isArray(body.excludePlugins)
          ? body.excludePlugins.filter((x): x is string => typeof x === "string")
          : []
        const result = await runStackInstall({
          db,
          user,
          hub,
          agent,
          stack,
          source,
          operationId,
          stackReviewDigest,
          confirm: body.confirm === true,
          allowUnreviewed: body.allowUnreviewed === true,
          excludePlugins,
          asyncMode: body.async === true,
          deps,
        })
        if (!result.ok) {
          return json(result.body, result.status)
        }
        return json({ operation: publicStackReceipt(result.receipt) }, result.status)
      })
      .catch((err) => {
        if (err instanceof HttpError) {
          return json({ error: err.message, code: err.code }, err.status)
        }
        return json(
          { error: err instanceof Error ? err.message : "install failed" },
          400,
        )
      })
  }

  if (!itemMatch) return null
  const stackId = safeDecode(itemMatch[1]!)
  const action = itemMatch[2] ?? ""
  if (!stackId || !STACK_ID_PATTERN.test(stackId)) {
    return json({ error: "invalid stack id" }, 400)
  }

  if (!action && req.method === "PUT") {
    keepAlive()
    return readJsonObject(req, STACK_BODY_MAX)
      .then(async (body) => {
        const raw = body.manifest ?? body
        const parsed = validatePluginStackManifest(raw)
        if (!parsed.ok) {
          return json(
            { error: "invalid stack manifest", issues: parsed.issues },
            400,
          )
        }
        if (parsed.stack.id !== stackId) {
          return json({ error: "manifest.id must match URL stack id" }, 400)
        }
        if (body.skipResolution !== true) {
          const semantic = await validateStackWithResolution(
            db,
            user.id,
            parsed.stack,
            deps,
          )
          if (!semantic.ok) {
            return json(
              { error: "stack validation failed", issues: semantic.issues },
              400,
            )
          }
        }
        const existing = readSavedStacks(db, user.id)
        const prev = existing.find((s) => s.id === stackId)
        const now = Date.now()
        const updated: SavedStack = {
          id: stackId,
          manifest: parsed.stack,
          source: prev?.source ?? "authored",
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
          ...(prev?.publishedVersion
            ? { publishedVersion: prev.publishedVersion }
            : {}),
        }
        writeSavedStacks(db, user.id, [
          ...existing.filter((s) => s.id !== stackId),
          updated,
        ])
        hub.emit(user.id, { type: "plugins.changed" })
        return json({ stack: updated })
      })
      .catch((err) => {
        if (err instanceof HttpError)
          return json({ error: err.message, code: err.code }, err.status)
        return json(
          { error: err instanceof Error ? err.message : "update failed" },
          500,
        )
      })
  }

  if (!action && req.method === "DELETE") {
    const existing = readSavedStacks(db, user.id)
    if (!existing.some((s) => s.id === stackId)) {
      return json({ error: `saved stack "${stackId}" not found` }, 404)
    }
    writeSavedStacks(
      db,
      user.id,
      existing.filter((s) => s.id !== stackId),
    )
    hub.emit(user.id, { type: "plugins.changed" })
    return json({ ok: true, id: stackId })
  }

  if (action === "publish" && req.method === "POST") {
    keepAlive()
    const callMarket = deps.marketplaceCall ?? marketplace
    if (!deps.marketplaceCall && !marketplaceConfigured(db)) {
      return json({ error: "marketplace is not configured" }, 503)
    }
    const saved = readSavedStacks(db, user.id).find((s) => s.id === stackId)
    if (!saved) {
      return json(
        { error: `saved stack "${stackId}" not found — create or save it first` },
        404,
      )
    }
    return readJsonObject(req, DEFAULT_JSON_BODY_MAX, true)
      .then(async (body) => {
        const notes = typeof body.notes === "string" ? body.notes : undefined
        const token = userMarketKey(db, user.id) ?? undefined
        // IMPORTANT: marketplace() serializes `init.json` (not `init.body`) and
        // throws HttpError on non-2xx answers.
        const res = await callMarket(
          db,
          "/api/stacks",
          {
            method: "POST",
            json: {
              manifest: saved.manifest,
              ...(notes !== undefined ? { notes } : {}),
            },
          },
          token,
        )
        const out = (await res.json().catch(() => ({}))) as Record<
          string,
          unknown
        >
        if (!res.ok) {
          return json(
            {
              error:
                typeof out.error === "string" ? out.error : "publish failed",
              ...(out.code ? { code: out.code } : {}),
              ...(out.issues ? { issues: out.issues } : {}),
            },
            res.status >= 400 && res.status < 600 ? res.status : 502,
          )
        }
        const all = readSavedStacks(db, user.id).map((s) =>
          s.id === stackId
            ? {
                ...s,
                publishedVersion: saved.manifest.version,
                updatedAt: Date.now(),
              }
            : s,
        )
        writeSavedStacks(db, user.id, all)
        hub.emit(user.id, { type: "plugins.changed" })
        return json(out, 201)
      })
      .catch((err) => {
        if (err instanceof HttpError) {
          return json({ error: err.message, code: err.code }, err.status)
        }
        return json(
          { error: err instanceof Error ? err.message : "publish failed" },
          502,
        )
      })
  }

  if (action === "uninstall" && req.method === "POST") {
    keepAlive()
    return readJsonObject(req, DEFAULT_JSON_BODY_MAX, true)
      .then(async (body) => {
        const result = await uninstallStack(db, user, hub, stackId, {
          removePlugins: body.removePlugins === true,
          deps,
        })
        return json(result)
      })
      .catch((err) => {
        if (err instanceof HttpError) {
          return json({ error: err.message, code: err.code }, err.status)
        }
        return json(
          { error: err instanceof Error ? err.message : "uninstall failed" },
          400,
        )
      })
  }

  return null
}
