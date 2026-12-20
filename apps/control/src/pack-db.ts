import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Db } from "@open-bot/db"
import {
  type DbIssue,
  type DbLogPage,
  type DbPushed,
  type DbQueryResult,
  type DbState,
  type DbStatementResult,
  PLUGIN_DB_OPS_MAX,
  PLUGIN_DB_STMTS_MAX,
  PLUGIN_ID_PATTERN,
  type PluginDatabase,
  validatePluginDatabase,
} from "@open-bot/plugin-kit"
import {
  createDbEventsResponse,
  parseSourceTag,
  parseTableFilter,
  publishDbChange,
} from "./db-events"
import type { EventHub } from "./events"
import { desktopRequestCheck } from "./desktop-lease"
import { HttpError } from "./http-error"
import type { PackDatabase } from "./pack-resources"
import { audience, catalog, catalogKey } from "./pack-state"
import {
  PLUGIN_DB_BODY_MAX,
  runPluginDbCall,
  sharedPluginDbDir,
} from "./plugin-db"
import { pageServerByToken } from "./plugin-pages"
import { teamMode } from "./team"

const OP_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

const PACK_DB_LIST_PATH = "/api/pack-db"
const PACK_DB_ROUTE =
  /^\/api\/pack-db\/([^/]+)\/([a-z0-9][a-z0-9-]{1,62})\/(state|pull|push|query|exec|events)$/

const PLUGIN_PACK_DB_LIST_PATH = "/api/plugins/pack-db"
const PLUGIN_PACK_DB_ROUTE =
  /^\/api\/plugins\/pack-db\/([^/]+)\/([a-z0-9][a-z0-9-]{1,62})\/(state|pull|query|exec|events)$/

export type PackDatabaseInfo = {
  packId: string
  packName: string
  dbId: string
  name: string
  description: string
  scope: "pack" | "group" | "organization"
  groupId?: string
  plugins?: string[]
  tables: string[]
}

export type ResolvedPackDatabase = PackDatabaseInfo & {
  owner: string
  spec: PluginDatabase
}

function generation(dir: string) {
  try {
    return readFileSync(join(dir, ".generation"), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw error
  }
}

function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

const notFound = () =>
  json({ error: "pack database not found", code: "pack_db_not_found" }, 404)

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const length = Number(req.headers.get("content-length") ?? "0")
  if (Number.isFinite(length) && length > PLUGIN_DB_BODY_MAX) {
    throw new HttpError(413, "request body too large", "body_too_large")
  }
  const text = await req.text()
  if (text.length > PLUGIN_DB_BODY_MAX) {
    throw new HttpError(413, "request body too large", "body_too_large")
  }
  let parsed: unknown = {}
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    throw new HttpError(400, "the body is not JSON", "bad_request")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "a JSON object is expected", "bad_request")
  }
  return parsed as Record<string, unknown>
}

function validSpec(spec: unknown): PluginDatabase | null {
  if (!spec || typeof spec !== "object") return null
  const issues: DbIssue[] = []
  if (!validatePluginDatabase(spec, "database.schema", issues)) return null
  return issues.length === 0 ? (spec as PluginDatabase) : null
}

function ownerFor(
  packId: string,
  entry: Pick<PackDatabase, "scope" | "groupId">,
): string {
  const scope = entry.scope ?? "pack"
  if (scope === "group") return `pack-db:group:${entry.groupId}`
  if (scope === "organization") return "pack-db:organization"
  return `pack-db:pack:${packId}`
}

export function resolveUserPackDatabases(
  db: Db,
  userId: string,
  pluginId?: string,
): ResolvedPackDatabase[] {
  if (teamMode(db) !== "team" || !db.getSetting(catalogKey)) return []
  const user = db.userById(userId)
  if (!user || user.disabled) return []
  const c = catalog(db)
  const groups = new Set(
    c.groups.filter((g) => g.members.includes(userId)).map((g) => g.id),
  )
  let packs: ReturnType<typeof audience>["packs"]
  try {
    packs = audience(db, c, userId).packs
  } catch {
    return []
  }
  const results: ResolvedPackDatabase[] = []
  const seen = new Set<string>()
  for (const pack of packs) {
    const dbs = pack.resources?.databases
    if (!Array.isArray(dbs) || dbs.length === 0) continue
    const packPluginIds = new Set(pack.plugins.map((p) => p.id))
    for (const entry of dbs) {
      if (!entry || typeof entry.id !== "string") continue
      if (!PLUGIN_ID_PATTERN.test(entry.id)) continue
      const scope = entry.scope ?? "pack"
      if (scope === "group" && (!entry.groupId || !groups.has(entry.groupId))) {
        continue
      }
      if (pluginId !== undefined) {
        const allowed = entry.plugins
          ? entry.plugins.includes(pluginId)
          : packPluginIds.has(pluginId)
        if (!allowed) continue
      }
      const spec = validSpec(entry.schema)
      if (!spec) continue
      const uniqueKey = `${pack.id}\0${entry.id}`
      if (seen.has(uniqueKey)) continue
      seen.add(uniqueKey)
      results.push({
        packId: pack.id,
        packName: pack.name,
        dbId: entry.id,
        name: entry.name ?? entry.id,
        description: entry.description ?? "",
        scope,
        ...(scope === "group" && entry.groupId
          ? { groupId: entry.groupId }
          : {}),
        ...(entry.plugins ? { plugins: [...entry.plugins] } : {}),
        tables: spec.tables.map((t) => t.name),
        owner: ownerFor(pack.id, entry),
        spec,
      })
    }
  }
  return results
}

function resolveAccess(
  db: Db,
  userId: string,
  packId: string,
  dbId: string,
  pluginId?: string,
) {
  const find = () =>
    resolveUserPackDatabases(db, userId, pluginId).find(
      (item) => item.packId === packId && item.dbId === dbId,
    ) ?? null
  const match = find()
  if (!match) return null
  const { owner, spec } = match
  const key = `\0shared\0${owner}\0${dbId}`
  const dir = sharedPluginDbDir()
  const epoch = generation(dir)
  const path = join(
    dir,
    createHash("sha256").update(owner).digest("hex"),
    `${dbId}.sqlite`,
  )
  const binding = createHash("sha256")
    .update(
      JSON.stringify(
        epoch
          ? [userId, pluginId ?? "", key, epoch]
          : [userId, pluginId ?? "", key],
      ),
    )
    .digest("hex")
  const declaration = JSON.stringify(spec)

  function check() {
    if (generation(dir) !== epoch) {
      throw new HttpError(
        409,
        "Database changed; reopen the app",
        "plugin_db_binding",
      )
    }
    const current = find()
    if (
      !current ||
      current.owner !== owner ||
      JSON.stringify(current.spec) !== declaration
    ) {
      throw new HttpError(
        403,
        "Pack database access changed",
        "plugin_db_access",
      )
    }
  }

  function changed(
    hub: Pick<EventHub, "emit">,
    seq: number,
    tables: string[],
    actor: string,
    source?: string,
  ) {
    const at = Date.now()
    publishDbChange({
      kind: "pack",
      key,
      packId,
      dbId,
      seq,
      tables,
      actor,
      ...(source ? { source } : {}),
      at,
    })
    for (const account of db.listUsers()) {
      if (account.disabled) continue
      const grants = resolveUserPackDatabases(db, account.id).filter(
        (item) => item.owner === owner && item.dbId === dbId,
      )
      for (const grant of grants) {
        hub.emit(account.id, {
          type: "pack-db.changed",
          properties: {
            packId: grant.packId,
            dbId: grant.dbId,
            seq,
            tables,
            actor,
            ...(source ? { source } : {}),
            at,
          },
        })
      }
    }
  }

  return {
    info: match,
    key,
    path,
    spec,
    shared: true as const,
    binding,
    check,
    changed,
  }
}

export function isPackDbPath(pathname: string): boolean {
  return pathname === PACK_DB_LIST_PATH || PACK_DB_ROUTE.test(pathname)
}

export function isPluginPackDbPath(pathname: string): boolean {
  return (
    pathname === PLUGIN_PACK_DB_LIST_PATH || PLUGIN_PACK_DB_ROUTE.test(pathname)
  )
}

function toPublicInfo(item: ResolvedPackDatabase): PackDatabaseInfo {
  return {
    packId: item.packId,
    packName: item.packName,
    dbId: item.dbId,
    name: item.name,
    description: item.description,
    scope: item.scope,
    ...(item.groupId ? { groupId: item.groupId } : {}),
    ...(item.plugins ? { plugins: item.plugins } : {}),
    tables: item.tables,
  }
}

function parseSince(raw: string | null): number | null {
  if (raw === null) return null
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

async function dispatchPackDbAction(options: {
  req: Request
  url: URL
  db: Db
  hub: Pick<EventHub, "emit">
  userId: string
  packId: string
  dbId: string
  action: string
  actor: string
  pluginId?: string
  allowPush: boolean
  enforceBinding: boolean
  checkDesktop?: () => void
}): Promise<Response> {
  const {
    req,
    url,
    db,
    hub,
    userId,
    packId,
    dbId,
    action,
    actor,
    pluginId,
    allowPush,
    enforceBinding,
  } = options
  const access = resolveAccess(db, userId, packId, dbId, pluginId)
  if (!access) return notFound()
  const { checkDesktop } = options
  if (checkDesktop) {
    const checkAccess = access.check
    access.check = () => {
      checkDesktop()
      checkAccess()
    }
  }

  const expected = req.headers.get("x-open-bot-db-binding")
  if (
    enforceBinding &&
    expected !== null &&
    expected !== access.binding
  ) {
    return json(
      { error: "Database changed; reopen the app", code: "plugin_db_binding" },
      409,
    )
  }

  if (action === "state") {
    if (req.method !== "GET") {
      return json(
        { error: "method not allowed", code: "method_not_allowed" },
        405,
      )
    }
    if (url.searchParams.has("access")) {
      return json({ binding: access.binding, shared: true })
    }
    const state = await runPluginDbCall<DbState>(access, "state", {})
    return json({
      ...state,
      binding: access.binding,
      shared: true,
      database: toPublicInfo(access.info),
    })
  }

  if (action === "pull") {
    if (req.method !== "GET") {
      return json(
        { error: "method not allowed", code: "method_not_allowed" },
        405,
      )
    }
    const since = Number(url.searchParams.get("since") ?? "0")
    if (!Number.isFinite(since) || since < 0) {
      throw new HttpError(400, "since is a cursor (0 or more)", "bad_request")
    }
    const limitRaw = url.searchParams.get("limit")
    const limit =
      limitRaw !== null && Number.isFinite(Number(limitRaw))
        ? Math.min(200, Math.max(1, Math.floor(Number(limitRaw))))
        : 200
    return json(
      await runPluginDbCall<DbLogPage>(access, "pull", {
        since: Math.floor(since),
        limit,
      }),
    )
  }

  if (action === "events") {
    if (req.method !== "GET") {
      return json(
        { error: "method not allowed", code: "method_not_allowed" },
        405,
      )
    }
    const state = await runPluginDbCall<DbState>(access, "state", {})
    return createDbEventsResponse({
      req,
      key: access.key,
      cursor: state.cursor,
      binding: access.binding,
      meta: { packId, dbId },
      tables: parseTableFilter(url.searchParams.get("tables")),
      since: parseSince(url.searchParams.get("since")),
      excludeSource: parseSourceTag(url.searchParams.get("excludeSource")),
      check: access.check,
    })
  }

  if (action === "push") {
    if (!allowPush) return notFound()
    if (req.method !== "POST") {
      return json(
        { error: "method not allowed", code: "method_not_allowed" },
        405,
      )
    }
    const body = await readBody(req)
    const ops = body.ops
    if (!Array.isArray(ops) || ops.length === 0) {
      throw new HttpError(400, "a push needs ops", "plugin_db_request")
    }
    if (ops.length > PLUGIN_DB_OPS_MAX) {
      throw new HttpError(
        400,
        `a push takes at most ${PLUGIN_DB_OPS_MAX} ops`,
        "plugin_db_request",
      )
    }
    for (const op of ops) {
      const record = op as { opId?: unknown; stmts?: unknown } | null
      if (
        typeof record !== "object" ||
        record === null ||
        typeof record.opId !== "string" ||
        !OP_ID.test(record.opId) ||
        !Array.isArray(record.stmts) ||
        record.stmts.length === 0 ||
        record.stmts.length > PLUGIN_DB_STMTS_MAX
      ) {
        throw new HttpError(
          400,
          `each op is { opId, stmts } — an id of letters, digits, ".", "_", "-", ":" and 1-${PLUGIN_DB_STMTS_MAX} statements`,
          "plugin_db_request",
        )
      }
    }
    const source = parseSourceTag(body.source)
    const pushed = await runPluginDbCall<DbPushed & { tables?: string[] }>(
      access,
      "push",
      { ops, actor },
    )
    const tables = Array.isArray(pushed.tables) ? pushed.tables : []
    if (pushed.applied.some((op) => !op.duplicate)) {
      access.changed(hub, pushed.cursor, tables, actor, source)
    }
    return json({ applied: pushed.applied, cursor: pushed.cursor, tables })
  }

  if (action === "query") {
    if (req.method !== "POST") {
      return json(
        { error: "method not allowed", code: "method_not_allowed" },
        405,
      )
    }
    const body = await readBody(req)
    if (typeof body.sql !== "string") {
      throw new HttpError(400, "a read needs an sql text", "plugin_db_request")
    }
    return json(
      await runPluginDbCall<DbQueryResult>(access, "query", {
        sql: body.sql,
        params: body.params,
        limit: body.limit,
      }),
    )
  }

  if (action === "exec") {
    if (req.method !== "POST") {
      return json(
        { error: "method not allowed", code: "method_not_allowed" },
        405,
      )
    }
    const body = await readBody(req)
    const stmts = Array.isArray(body.stmts)
      ? body.stmts
      : body.sql !== undefined
        ? [{ sql: body.sql, params: body.params }]
        : []
    if (stmts.length === 0 || stmts.length > PLUGIN_DB_STMTS_MAX) {
      throw new HttpError(
        400,
        `a write takes 1-${PLUGIN_DB_STMTS_MAX} statements`,
        "plugin_db_request",
      )
    }
    const source = parseSourceTag(body.source)
    const outcome = await runPluginDbCall<{
      seq: number
      results: DbStatementResult[]
      tables?: string[]
    }>(access, "write", {
      stmts,
      actor,
      ...(typeof body.opId === "string" ? { opId: body.opId } : {}),
    })
    const tables = Array.isArray(outcome.tables) ? outcome.tables : []
    access.changed(hub, outcome.seq, tables, actor, source)
    return json({ seq: outcome.seq, results: outcome.results, tables })
  }

  return json({ error: "method not allowed", code: "method_not_allowed" }, 405)
}

/**
 * Dashboard (session cookie) and desktop agent (`ob-db`, bearer token) routes:
 * - `GET /api/pack-db`
 * - `GET /api/pack-db/:packId/:dbId/{state,pull,events}`
 * - `POST /api/pack-db/:packId/:dbId/{push,query,exec}`
 */
export async function handlePackDb(
  req: Request,
  url: URL,
  db: Db,
  user: { id: string },
  hub: Pick<EventHub, "emit">,
  agent = false,
  sessionHash?: string,
): Promise<Response | null> {
  const pluginHeader = req.headers.get("x-open-bot-plugin-id")?.trim()
  const pluginId =
    pluginHeader && PLUGIN_ID_PATTERN.test(pluginHeader)
      ? pluginHeader
      : undefined
  if (pluginHeader && !pluginId) {
    return json({ error: "invalid plugin id", code: "bad_request" }, 400)
  }

  const checkDesktop = desktopRequestCheck(req, user.id, sessionHash, pluginId ?? null)
  if (url.pathname === PACK_DB_LIST_PATH) {
    if (req.method !== "GET") {
      return json(
        { error: "method not allowed", code: "method_not_allowed" },
        405,
      )
    }
    const databases = resolveUserPackDatabases(db, user.id, pluginId).map(
      toPublicInfo,
    )
    return json({ databases })
  }

  const match = url.pathname.match(PACK_DB_ROUTE)
  if (!match?.[1] || !match[2] || !match[3]) return null
  let packId: string
  try {
    packId = decodeURIComponent(match[1])
  } catch {
    return json({ error: "invalid pack id", code: "bad_request" }, 400)
  }
  const dbId = match[2]
  const action = match[3]
  const actor = agent
    ? `agent:${user.id}`
    : pluginId
      ? `frame:${pluginId}:${user.id}`
      : `user:${user.id}`

  return dispatchPackDbAction({
    req,
    url,
    db,
    hub,
    userId: user.id,
    packId,
    dbId,
    action,
    actor,
    pluginId,
    allowPush: true,
    enforceBinding: !agent,
    checkDesktop,
  })
}

/**
 * Page server routes authenticated with `x-open-bot-page-token`:
 * - `GET /api/plugins/pack-db`
 * - `GET /api/plugins/pack-db/:packId/:dbId/{state,pull,events}`
 * - `POST /api/plugins/pack-db/:packId/:dbId/{query,exec}`
 */
export async function handlePluginPackDb(
  req: Request,
  url: URL,
  db: Db,
  hub: Pick<EventHub, "emit">,
): Promise<Response | null> {
  if (!isPluginPackDbPath(url.pathname)) return null
  const token = req.headers.get("x-open-bot-page-token") ?? ""
  const owner = token ? pageServerByToken(token) : null
  if (!owner) {
    return json({ error: "unauthorized", code: "unauthorized" }, 401)
  }

  if (url.pathname === PLUGIN_PACK_DB_LIST_PATH) {
    if (req.method !== "GET") {
      return json(
        { error: "method not allowed", code: "method_not_allowed" },
        405,
      )
    }
    const databases = resolveUserPackDatabases(
      db,
      owner.userId,
      owner.pluginId,
    ).map(toPublicInfo)
    return json({ databases })
  }

  const match = url.pathname.match(PLUGIN_PACK_DB_ROUTE)
  if (!match?.[1] || !match[2] || !match[3]) return null
  let packId: string
  try {
    packId = decodeURIComponent(match[1])
  } catch {
    return json({ error: "invalid pack id", code: "bad_request" }, 400)
  }
  const dbId = match[2]
  const action = match[3]

  return dispatchPackDbAction({
    req,
    url,
    db,
    hub,
    userId: owner.userId,
    packId,
    dbId,
    action,
    actor: `plugin:${owner.pluginId}:${owner.userId}`,
    pluginId: owner.pluginId,
    allowPush: false,
    enforceBinding: false,
  })
}
