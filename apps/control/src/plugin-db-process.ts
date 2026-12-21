import {
  type DbStatement,
  PLUGIN_DB_OPS_MAX,
  type PluginDatabase,
  parseDbStatement,
} from "@open-bot/plugin-kit"
import { DbEngineError, PluginDbEngine } from "./plugin-db-engine"

/**
 * The plugin database process. One per plugin database (user + plugin):
 * it owns that one SQLite file and nothing else, so plugin SQL — screened,
 * but still plugin code's idea of a query — runs outside the control
 * plane's event loop. A request past its budget is answered by killing this
 * process (`plugin_db_timeout`): its file is consistent (WAL) and the next
 * request starts a fresh one.
 *
 * Protocol: newline-delimited JSON on stdin, one JSON line per answer on
 * stdout — `{"id":n,"method":"…","args":{…}}` in, `{"id":n,"ok":true,
 * "value":…}` or `{"id":n,"ok":false,"error":{"code","message"}}` out.
 * `open` comes first (the file and the declared schema); stdin closing ends
 * the process. Requests are handled one at a time, in order.
 */

type Request = { id: number; method: string; args: Record<string, unknown> }

const OP_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

let engine: PluginDbEngine | null = null

// Anything still a bigint never crossed the wire: the tagged form is the
// codec's, so it is used here too rather than losing the value.
const wire = (value: unknown) =>
  JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? { $int: item.toString() } : item,
  )

async function answer(message: unknown) {
  await Bun.write(Bun.stdout, `${wire(message)}\n`)
}

function statements(raw: unknown): DbStatement[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new DbEngineError("plugin_db_request", "a write needs a statement")
  }
  const out: DbStatement[] = []
  for (const item of raw) {
    const parsed = parseDbStatement(item)
    if (typeof parsed === "string") {
      throw new DbEngineError("plugin_db_request", parsed)
    }
    out.push(parsed)
  }
  return out
}

function state() {
  if (!engine) throw new DbEngineError("plugin_db_request", "not opened")
  return {
    schema: engine.schema(),
    cursor: engine.cursor(),
    floor: engine.floor(),
  }
}

// Several ops as one visit: each is its own transaction (and its own log
// entry — an op that fails leaves the ones before it written), and the log
// is compacted once at the end.
function push(args: Record<string, unknown>) {
  if (!engine) throw new DbEngineError("plugin_db_request", "not opened")
  const ops = args.ops
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new DbEngineError("plugin_db_request", "a push needs an op")
  }
  if (ops.length > PLUGIN_DB_OPS_MAX) {
    throw new DbEngineError(
      "plugin_db_request",
      `a push takes at most ${PLUGIN_DB_OPS_MAX} ops`,
    )
  }
  const actor = typeof args.actor === "string" && args.actor.trim()
    ? args.actor.trim().slice(0, 64)
    : "client"
  const applied: unknown[] = []
  const tables = new Set<string>()
  for (const op of ops) {
    if (typeof op !== "object" || op === null || typeof op.opId !== "string") {
      throw new DbEngineError("plugin_db_request", "an op needs an opId")
    }
    const record = op as { opId: string; stmts: unknown }
    if (!OP_ID.test(record.opId)) {
      throw new DbEngineError("plugin_db_request", "an op needs an opId")
    }
    const outcome = engine.write(
      actor,
      record.opId,
      statements(record.stmts),
      { compact: false },
    )
    if (!outcome.duplicate) {
      for (const change of outcome.changes) tables.add(change.t)
    }
    applied.push({
      opId: record.opId,
      seq: outcome.seq,
      results: outcome.results,
      duplicate: outcome.duplicate,
    })
  }
  engine.compactIfNeeded()
  return { applied, cursor: engine.cursor(), tables: [...tables].sort() }
}

async function handle(request: Request) {
  try {
    const { method, args } = request
    let value: unknown
    if (method === "open") {
      engine = PluginDbEngine.open(
        String(args.path ?? ""),
        args.spec as PluginDatabase,
        undefined,
        args.shared === true,
      )
      value = state()
    } else if (method === "state") value = state()
    else if (method === "receipt" || method === "deliveries") {
      if (!engine) throw new DbEngineError("plugin_db_request", "not opened")
      if (method === "receipt") {
        const timing = {}
        value = { ...engine.receipt(args, timing), ...timing }
      } else value = engine.deliveries(args.source)
    } else if (method === "push") value = push(args)
    else if (method === "write") {
      if (!engine) throw new DbEngineError("plugin_db_request", "not opened")
      const actor = typeof args.actor === "string" && args.actor.trim()
        ? args.actor.trim().slice(0, 64)
        : "server"
      const outcome = engine.write(
        actor,
        String(args.opId ?? `srv-${crypto.randomUUID()}`),
        statements(
          args.stmts ??
            (args.sql !== undefined
              ? [{ sql: args.sql, params: args.params }]
              : []),
        ),
      )
      const tables = [...new Set(outcome.changes.map((c) => c.t))].sort()
      value = {
        seq: outcome.seq,
        results: outcome.results,
        changes: outcome.changes,
        tables,
      }
    } else if (method === "query") {
      if (!engine) throw new DbEngineError("plugin_db_request", "not opened")
      if (typeof args.sql !== "string") {
        throw new DbEngineError("plugin_db_request", "a read needs an sql text")
      }
      const parsed = parseDbStatement({ sql: args.sql, params: args.params })
      if (typeof parsed === "string") {
        throw new DbEngineError("plugin_db_request", parsed)
      }
      value = engine.read(parsed.sql, parsed.params ?? [], args.limit as number)
    } else if (method === "pull")
      value = engine?.pull(Number(args.since ?? 0), Number(args.limit ?? 200))
    else if (method === "counts") value = engine?.counts()
    else
      throw new DbEngineError("plugin_db_request", `unknown method ${method}`)
    if (value === undefined) {
      throw new DbEngineError("plugin_db_request", "not opened")
    }
    await answer({ id: request.id, ok: true, value })
  } catch (error) {
    await answer({
      id: request.id,
      ok: false,
      error: {
        code:
          error instanceof DbEngineError ? error.code : "plugin_db_unavailable",
        message: error instanceof Error ? error.message : "the database failed",
      },
    })
  }
}

export async function runPluginDbWorker(): Promise<void> {
  const decoder = new TextDecoder()
  let buffer = ""
  const drain = async () => {
    let newline = buffer.indexOf("\n")
    while (newline !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf("\n")
      if (line.trim().length === 0) continue
      await handle(JSON.parse(line) as Request)
    }
  }
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true })
    try {
      await drain()
    } catch {
      // stdout is gone: nothing left to answer
      return
    }
  }
  buffer += decoder.decode()
  if (buffer.trim().length > 0) {
    try {
      await handle(JSON.parse(buffer) as Request)
    } catch {}
  }
}

if (import.meta.main) {
  await runPluginDbWorker()
  process.exit(0)
}
