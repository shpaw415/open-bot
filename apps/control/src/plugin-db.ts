import { createHash } from "node:crypto"
import { readFileSync, rmSync } from "node:fs"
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
  PLUGIN_DB_TIMEOUT_MS,
  type PluginDatabase,
  validatePluginDatabase,
} from "@open-bot/plugin-kit"
import type { WorkerShape } from "@open-bot/plugin-kit/worker"
import {
  createDbEventsResponse,
  parseSourceTag,
  parseTableFilter,
  publishDbChange,
} from "./db-events"
import { desktopRequestCheck } from "./desktop-lease"
import { dataDir } from "./env"
import type { EventHub } from "./events"
import { HttpError, RetryableError } from "./http-error"
import { packBinding } from "./pack-state"
import type { ReceiptResult } from "./plugin-db-engine"
import { pageServerByToken } from "./plugin-pages"
import { auditCommit, auditFanout, queued } from "./workers/audit"

/**
 * Plugin databases (`dashboard.database`): one SQLite file per owner and
 * plugin under DATA_DIR/plugin-db, each owned by one database process
 * (plugin-db-process.ts) for as long as it is asked for.
 *
 * Two ways in, for the plugin's two halves:
 * - the dashboard's frames (session cookie): the log (`state`, `pull`) and
 *   writes (`push`, idempotent by op id) — a frame's mirror replays the log;
 * - the page server (its page token, from the desktop): `query` and `exec`.
 * Every write is one ordered log: whoever wrote it, every mirror converges
 * on the same rows.
 */

export const PLUGIN_DB_BODY_MAX = 4_000_000
/** A database process nobody asks for this long is retired. */
export const PLUGIN_DB_IDLE_MS = 60_000

const OP_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const PROCESS_ENTRY = join(import.meta.dir, "plugin-db-process.ts")

let root = join(dataDir, "plugin-db")

/** Point the files elsewhere (a test's temporary directory). */
export function setPluginDbRootForTests(dir: string) {
  root = dir
}

/** One request's budget in the database process. */
export function pluginDbTimeoutMs(): number {
  const raw = Number(process.env.OPEN_BOT_PLUGIN_DB_TIMEOUT_MS)
  if (!Number.isFinite(raw) || raw <= 0) return PLUGIN_DB_TIMEOUT_MS
  return Math.min(30_000, Math.max(200, Math.round(raw)))
}

// The directory is named by a digest of the user id, not the id itself:
// ids that differ only in punctuation must never share a directory.
export function pluginDbDir(userId: string): string {
  return join(
    root,
    createHash("sha256").update(userId).digest("hex").slice(0, 32),
  )
}

export function pluginDatabasePath(userId: string, pluginId: string): string {
  return join(pluginDbDir(userId), `${pluginId}.sqlite`)
}

export function sharedPluginDbDir() {
  return join(root, "shared")
}

function generation(dir: string) {
  try {
    return readFileSync(join(dir, ".generation"), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw error
  }
}

type Answer =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: { code: string; message: string } }

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

type Child = {
  declaration?: string
  proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>
  pending: Map<number, Pending>
  nextId: number
  dead: boolean
  stderr: string[]
}

const children = new Map<string, Child>()
const queues = new Map<string, Promise<unknown>>()
// Includes workers still opening or retiring, until the OS confirms exit.
const workers = new Map<Child, string>()
const restoring = new Set<string>()

export async function withPrivateDbRestore<T>(
  userId: string,
  swap: () => Promise<T>,
) {
  if (restoring.has(userId))
    throw new Error("plugin database restore in progress")
  restoring.add(userId)
  try {
    const exits = []
    for (const [child, key] of workers) {
      if (!key.startsWith(`${userId}\0`)) continue
      clearTimeout(idles.get(key))
      idles.delete(key)
      kill(child)
      exits.push(child.proc.exited)
    }
    await Promise.all(exits)
    return await swap()
  } finally {
    restoring.delete(userId)
  }
}

// What the database answered, as an HTTP error: a write SQLite or a limit
// refused is the plugin's to fix (400); a process that had to be killed or
// ended is not (503 — the next attempt starts a fresh process).
function dbError(code: string, message: string): HttpError {
  if (code === "plugin_db_timeout") return new HttpError(503, message, code)
  if (code === "plugin_db_unavailable") {
    return new RetryableError(503, message, code, 1)
  }
  return new HttpError(400, message, code)
}

function settle(child: Child, message: string) {
  child.dead = true
  for (const pending of child.pending.values()) {
    clearTimeout(pending.timer)
    pending.reject(new RetryableError(503, message, "plugin_db_unavailable", 1))
  }
  child.pending.clear()
}

function kill(child: Child) {
  child.dead = true
  try {
    child.proc.kill("SIGKILL")
  } catch {
    // already gone
  }
  settle(child, "the plugin's database process was stopped")
}

function spawn(key: string): Child {
  const proc = Bun.spawn([process.execPath, PROCESS_ENTRY], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const child: Child = {
    proc,
    pending: new Map(),
    nextId: 1,
    dead: false,
    stderr: [],
  }
  workers.set(child, key)
  const decoder = new TextDecoder()
  void (async () => {
    let buffer = ""
    try {
      const reader = proc.stdout.getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf("\n")
        while (newline !== -1) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (line.trim().length === 0) continue
          let answer: Answer | null = null
          try {
            answer = JSON.parse(line) as Answer
          } catch {
            continue
          }
          const pending = child.pending.get(answer.id)
          if (!pending) continue
          child.pending.delete(answer.id)
          clearTimeout(pending.timer)
          if (answer.ok) pending.resolve(answer.value)
          else {
            pending.reject(dbError(answer.error.code, answer.error.message))
          }
        }
      }
    } catch {
      // the pipe closed
    }
    settle(child, "the plugin's database process ended")
  })()
  void (async () => {
    try {
      const reader = proc.stderr.getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        child.stderr.push(decoder.decode(value, { stream: true }))
        if (child.stderr.length > 8) child.stderr.shift()
      }
    } catch {
      // the pipe closed
    }
  })()
  void proc.exited.then(() => {
    workers.delete(child)
    settle(child, "the plugin's database process ended")
    for (const [key, known] of children) {
      if (known === child) children.delete(key)
    }
  })
  return child
}

function request(
  child: Child,
  method: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = child.nextId++
    const timer = setTimeout(() => {
      child.pending.delete(id)
      // A commit may already be durable if its answer was lost. The file
      // stays consistent and the broker must look up the original event.
      kill(child)
      reject(
        new HttpError(
          503,
          `the plugin's database did not answer within ${timeoutMs} ms — the statement was stopped`,
          "plugin_db_timeout",
        ),
      )
    }, timeoutMs)
    child.pending.set(id, { resolve, reject, timer })
    try {
      child.proc.stdin.write(`${JSON.stringify({ id, method, args })}\n`)
      void Promise.resolve(child.proc.stdin.flush()).catch(() => {})
    } catch (error) {
      clearTimeout(timer)
      child.pending.delete(id)
      reject(error)
    }
  })
}

const idles = new Map<string, ReturnType<typeof setTimeout>>()

function scheduleIdle(key: string, child: Child) {
  const prior = idles.get(key)
  if (prior) clearTimeout(prior)
  const timer = setTimeout(() => {
    idles.delete(key)
    if (children.get(key) !== child || child.dead) return
    // stdin closing ends the process once its current answer is written.
    children.delete(key)
    try {
      child.proc.stdin.end()
    } catch {
      kill(child)
      return
    }
    const force = setTimeout(() => kill(child), 5_000)
    force.unref?.()
  }, PLUGIN_DB_IDLE_MS)
  timer.unref?.()
  idles.set(key, timer)
}

export type DbCallTarget = {
  key: string
  path: string
  spec: PluginDatabase
  check: () => void
  shared: boolean
}

// Every request for one database runs on one queue: a request is sent when
// the previous one is answered, so a process is never asked two things at
// once and a request's budget is spent on its own work alone.
export function runPluginDbCall<T>(
  { key, path, spec, check, shared }: DbCallTarget,
  method: string,
  args: Record<string, unknown>,
): Promise<T> {
  return call<T>({ key, path, spec, check, shared }, method, args)
}

function call<T>(
  { key, path, spec, check, shared }: DbCallTarget,
  method: string,
  args: Record<string, unknown>,
): Promise<T> {
  const timeoutMs = pluginDbTimeoutMs()
  const previous = queues.get(key) ?? Promise.resolve()
  const leave = method === "receipt" ? queued() : undefined
  const run = previous
    .catch(() => {})
    .then(async () => {
      leave?.()
      check()
      const prior = idles.get(key)
      if (prior) clearTimeout(prior)
      let child = children.get(key)
      const declaration = JSON.stringify(spec)
      if (child && child.declaration !== declaration) kill(child)
      if (!child || child.dead) {
        child = spawn(key)
        child.declaration = declaration
        try {
          await request(child, "open", { path, spec, shared }, timeoutMs)
        } catch (error) {
          kill(child)
          throw error
        }
        children.set(key, child)
      }
      const active = child
      try {
        check()
        const result = await request(active, method, args, timeoutMs)
        check()
        return result
      } finally {
        scheduleIdle(key, active)
      }
    })
  queues.set(key, run)
  void run
    .catch(() => {})
    .finally(() => {
      if (queues.get(key) === run) queues.delete(key)
    })
  return run as Promise<T>
}

/** Stop every database process (a shutdown, or a test's cleanup). */
export function stopPluginDatabases() {
  for (const timer of idles.values()) clearTimeout(timer)
  idles.clear()
  queues.clear()
  for (const child of children.values()) kill(child)
  children.clear()
}

/** Remove one plugin's database for one user — its file and its process. */
export function deletePluginDatabase(userId: string, pluginId: string) {
  const key = `${userId}\0${pluginId}`
  const timer = idles.get(key)
  if (timer) clearTimeout(timer)
  idles.delete(key)
  const child = children.get(key)
  if (child) kill(child)
  children.delete(key)
  const base = pluginDatabasePath(userId, pluginId)
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${base}${suffix}`, { force: true })
  }
}

/** Remove every plugin database of one user (account deleted, desktop reset). */
export function deleteUserPluginDatabases(userId: string) {
  const dir = pluginDbDir(userId)
  for (const key of [...children.keys()]) {
    if (key.startsWith(`${userId}\0`)) {
      const child = children.get(key)
      if (child) kill(child)
      children.delete(key)
    }
  }
  for (const key of [...idles.keys()]) {
    if (key.startsWith(`${userId}\0`)) {
      clearTimeout(idles.get(key))
      idles.delete(key)
    }
  }
  rmSync(dir, { force: true, recursive: true })
}

/** Remove every plugin database (factory reset). */
export function deleteAllPluginDatabases() {
  stopPluginDatabases()
  rmSync(root, { force: true, recursive: true })
}

function databaseOf(
  row: { enabled: boolean; manifest: unknown } | null,
): PluginDatabase | null {
  if (!row?.enabled) return null
  const manifest = row.manifest as {
    dashboard?: { database?: unknown }
  } | null
  const database = manifest?.dashboard?.database
  if (!database || typeof database !== "object") return null
  // The declaration as the validator accepts it — a stored manifest is read
  // again before any of it becomes SQL.
  const issues: DbIssue[] = []
  if (!validatePluginDatabase(database, "dashboard.database", issues)) {
    return null
  }
  return issues.length === 0 ? (database as PluginDatabase) : null
}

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

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })

const notFound = () =>
  json({ error: "plugin database not found", code: "plugin_db_not_found" }, 404)

type Access = NonNullable<ReturnType<typeof resolveAccess>>

function resolveAccess(
  db: Db,
  userId: string,
  pluginId: string,
  resolve = packBinding,
) {
  const spec = databaseOf(db.installedPlugin(userId, pluginId))
  if (!spec) return null
  const owner = resolve(db, userId, pluginId)
  if (!owner) return null
  const declaration = JSON.stringify(spec)
  return bindDatabase(
    db,
    userId,
    pluginId,
    pluginId,
    owner,
    spec,
    resolve,
    () => {
      if (
        resolve(db, userId, pluginId) !== owner ||
        JSON.stringify(databaseOf(db.installedPlugin(userId, pluginId))) !==
          declaration
      )
        throw new HttpError(
          403,
          "Plugin database access changed",
          "plugin_db_access",
        )
    },
  )
}

// All callers share restore fencing, one queue per physical owner and change
// publication. Only the host chooses storage identity and the access check.
function bindDatabase(
  db: Db,
  userId: string,
  pluginId: string,
  storage: string,
  owner: string,
  spec: PluginDatabase,
  resolve: typeof packBinding,
  authorize: () => void,
) {
  const shared = owner !== userId
  const key = shared
    ? `\0shared\0${owner}\0${storage}`
    : `${userId}\0${storage}`
  const dir = shared ? sharedPluginDbDir() : pluginDbDir(userId)
  const epoch = generation(dir)
  const path = shared
    ? join(
        dir,
        createHash("sha256").update(owner).digest("hex"),
        `${pluginId}.sqlite`,
      )
    : pluginDatabasePath(userId, storage)
  // A precondition, never a selector. Also pin the account if the cookie changes.
  const binding = createHash("sha256")
    .update(JSON.stringify(epoch ? [userId, key, epoch] : [userId, key]))
    .digest("hex")
  function check() {
    if (!shared && restoring.has(userId)) {
      throw dbError("plugin_db_unavailable", "Database restore in progress")
    }
    if (generation(dir) !== epoch)
      throw new HttpError(
        409,
        "Database changed; reopen the app",
        "plugin_db_binding",
      )
    authorize()
  }
  function changed(
    hub: Pick<EventHub, "emit">,
    seq: number,
    tables: string[] = [],
    actor = "client",
    source?: string,
  ) {
    const emit = (id: string) =>
      hub.emit(id, { type: "plugin-db.changed", properties: { pluginId, seq } })
    publishDbChange({
      kind: "plugin",
      key,
      pluginId,
      seq,
      tables,
      actor,
      ...(source ? { source } : {}),
      at: Date.now(),
    })
    if (!shared) return emit(userId)
    for (const row of db.installedPluginsByPluginId(pluginId)) {
      if (databaseOf(row) && resolve(db, row.userId, pluginId) === owner)
        emit(row.userId)
    }
  }
  return { key, path, spec, check, shared, binding, changed }
}

export function workerLedgerId(installation: string) {
  return `worker_${createHash("sha256").update(installation).digest("hex")}`
}

export async function reapWorkerLedgers(db: Db) {
  // Include processes still opening a file. Wait outside the SQL transaction,
  // then recheck retirement and refuse to release storage that is still busy.
  const keys = new Set(
    db.workers
      .retiredLedgers()
      .map((l) => `${l.user_id}\0${workerLedgerId(l.installation)}`),
  )
  const exits = []
  for (const [child, key] of workers) {
    if (!keys.has(key)) continue
    kill(child)
    exits.push(child.proc.exited)
  }
  await Promise.all([
    ...exits,
    ...Array.from(keys, (key) => queues.get(key)?.catch(() => {})),
  ])
  const busy = new Set(workers.values())
  return db.workers.reapLedgers((user, id) => {
    const storage = workerLedgerId(id)
    const key = `${user}\0${storage}`
    if (
      !keys.has(key) ||
      restoring.has(user) ||
      queues.has(key) ||
      busy.has(key)
    )
      throw Error("Worker ledger busy")
    deletePluginDatabase(user, storage)
  })
}

// Narrow internal adapter. The broker supplies an already-authorized provider,
// never a request token. Callers cannot select a file, opId or SQL statement.
export function workerLedger(
  db: Db,
  hub: Pick<EventHub, "emit">,
  user: string,
  provider: {
    plugin: string
    installation: string
    spec: PluginDatabase
    table: string
    fields?: WorkerShape
  },
  check: () => void,
) {
  check()
  const { plugin, installation, spec, table } = provider
  const access = bindDatabase(
    db,
    user,
    plugin,
    workerLedgerId(installation),
    user,
    spec,
    packBinding,
    check,
  )
  return {
    deliveries(source: string) {
      access.check()
      return call<{ receipt: string; at: number }[]>(access, "deliveries", {
        source,
      })
    },
    async store(
      source: string,
      receipt: string,
      fingerprint: string,
      row?: unknown,
    ) {
      access.check()
      const { commitMs, ...result } = await call<
        ReceiptResult & { commitMs?: number }
      >(access, "receipt", {
        source,
        table,
        receipt,
        fingerprint,
        fields: provider.fields,
        row,
      })
      if (result.status === "inserted") {
        if (commitMs !== undefined) auditCommit(commitMs)
        const began = performance.now()
        access.changed(hub, result.seq, [table], "worker")
        auditFanout(performance.now() - began)
      }
      return result
    },
  }
}

const SESSION_ROUTE =
  /^\/api\/plugins\/db\/([a-z0-9][a-z0-9-]{1,62})\/(state|pull|push)$/

/** Whether a request path belongs to the session routes below. */
export function isPluginDbPath(pathname: string): boolean {
  return SESSION_ROUTE.test(pathname)
}

/**
 * The dashboard's routes (session cookie, resolved by the caller):
 * `GET …/state`, `GET …/pull?since=N`, `POST …/push` for
 * `/api/plugins/db/<pluginId>/…`.
 */
export async function handlePluginDb(
  req: Request,
  url: URL,
  db: Db,
  user: { id: string },
  hub: Pick<EventHub, "emit">,
  resolve = packBinding,
  sessionHash?: string,
): Promise<Response | null> {
  const match = url.pathname.match(SESSION_ROUTE)
  if (!match?.[1]) return null
  const pluginId = match[1]
  const action = match[2]
  const checkDesktop = desktopRequestCheck(req, user.id, sessionHash, pluginId)
  const access = resolveAccess(db, user.id, pluginId, resolve)
  if (!access) return notFound()
  if (checkDesktop) {
    const checkAccess = access.check
    access.check = () => {
      checkDesktop()
      checkAccess()
    }
  }
  const { binding, shared } = access
  const expected = req.headers.get("x-open-bot-db-binding")
  if (
    expected !== binding &&
    (expected !== null || (shared && action !== "state"))
  ) {
    return json(
      { error: "Database changed; reopen the app", code: "plugin_db_binding" },
      409,
    )
  }
  if (req.method === "GET" && action === "state") {
    if (url.searchParams.has("access")) return json({ binding, shared })
    return json({
      ...(await call<DbState>(access, "state", {})),
      binding,
      shared,
    })
  }
  if (req.method === "GET" && action === "pull") {
    const since = Number(url.searchParams.get("since") ?? "0")
    if (!Number.isFinite(since) || since < 0) {
      throw new HttpError(400, "since is a cursor (0 or more)", "bad_request")
    }
    return json(
      await call<DbLogPage>(access, "pull", {
        since: Math.floor(since),
      }),
    )
  }
  if (req.method === "POST" && action === "push") {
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
    const pushed = await call<DbPushed & { tables?: string[] }>(
      access,
      "push",
      { ops },
    )
    const tables = Array.isArray(pushed.tables) ? pushed.tables : []
    // Wrote something: every mirror of this database is told to pull.
    if (pushed.applied.some((op) => !op.duplicate)) {
      access.changed(hub, pushed.cursor, tables, user.id, source)
    }
    return json({ applied: pushed.applied, cursor: pushed.cursor })
  }
  return json({ error: "method not allowed", code: "method_not_allowed" }, 405)
}

export function isPluginDbPagePath(pathname: string): boolean {
  return (
    pathname === "/api/plugins/db/query" ||
    pathname === "/api/plugins/db/exec" ||
    pathname === "/api/plugins/db/events"
  )
}

/**
 * The page server's routes — authenticated by the page token the control
 * plane injects into every request it proxies to that server, which says
 * which user's which plugin is asking: `POST /api/plugins/db/query`
 * `{ sql, params?, limit? }`, `POST /api/plugins/db/exec`
 * `{ stmts: [{ sql, params? }] }` (or one `{ sql, params }`), and
 * `GET /api/plugins/db/events` (SSE live change notifications).
 */
export async function handlePluginDbPage(
  req: Request,
  url: URL,
  db: Db,
  hub: Pick<EventHub, "emit">,
  resolve = packBinding,
): Promise<Response> {
  const token = req.headers.get("x-open-bot-page-token") ?? ""
  const owner = token ? pageServerByToken(token) : null
  if (!owner) {
    return json({ error: "unauthorized", code: "unauthorized" }, 401)
  }
  const access = resolveAccess(db, owner.userId, owner.pluginId, resolve)
  if (!access) return notFound()
  if (url.pathname === "/api/plugins/db/events") {
    if (req.method !== "GET") {
      return json(
        { error: "method not allowed", code: "method_not_allowed" },
        405,
      )
    }
    const state = await call<DbState>(access, "state", {})
    const sinceRaw = url.searchParams.get("since")
    const sinceNum = sinceRaw !== null ? Number(sinceRaw) : null
    const since =
      sinceNum !== null && Number.isFinite(sinceNum) && sinceNum >= 0
        ? Math.floor(sinceNum)
        : null
    return createDbEventsResponse({
      req,
      key: access.key,
      cursor: state.cursor,
      binding: access.binding,
      meta: { pluginId: owner.pluginId },
      tables: parseTableFilter(url.searchParams.get("tables")),
      since,
      excludeSource: parseSourceTag(url.searchParams.get("excludeSource")),
      check: access.check,
    })
  }
  if (req.method !== "POST") {
    return json(
      { error: "method not allowed", code: "method_not_allowed" },
      405,
    )
  }
  const body = await readBody(req)
  if (url.pathname === "/api/plugins/db/query") {
    if (typeof body.sql !== "string") {
      throw new HttpError(400, "a read needs an sql text", "plugin_db_request")
    }
    return json(
      await call<DbQueryResult>(access, "query", {
        sql: body.sql,
        params: body.params,
        limit: body.limit,
      }),
    )
  }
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
  const outcome = await call<{
    seq: number
    results: DbStatementResult[]
    tables?: string[]
  }>(access, "write", {
    stmts,
    actor: `plugin:${owner.pluginId}:${owner.userId}`,
    ...(typeof body.opId === "string" ? { opId: body.opId } : {}),
  })
  const tables = Array.isArray(outcome.tables) ? outcome.tables : []
  access.changed(
    hub,
    outcome.seq,
    tables,
    `plugin:${owner.pluginId}:${owner.userId}`,
    source,
  )
  return json({ seq: outcome.seq, results: outcome.results, tables })
}

/** Where the files live, for a status line or a test. */
export function pluginDbRoot(): string {
  return root
}
