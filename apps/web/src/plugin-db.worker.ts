import * as SQLite from "wa-sqlite"
import SQLiteESMFactory from "wa-sqlite/dist/wa-sqlite-async.mjs"
import { IDBBatchAtomicVFS } from "wa-sqlite/src/examples/IDBBatchAtomicVFS.js"
import { contentVersion } from "../../../packages/message-sync"
import {
  type DbValue,
  decodeDbValue,
} from "../../../packages/plugin-kit/src/database"
import { type MirrorSql, PluginDbMirror } from "./plugin-db-engine"

// One plugin database mirror per worker: the page's SQL runs here, outside
// the dashboard's thread, in a file the browser keeps per account and
// plugin (IndexedDB, Web Locks — the conversation cache's own VFS). The
// main thread talks to it in { id, method, args } / { id, value | error }
// messages; one operation at a time (wa-sqlite's async build allows no
// other way). wa-sqlite answers an integer past the safe range as a BigInt
// and inside it as a number: both are left as they are — a page reads what
// its table holds.

let mirror: PluginDbMirror | null = null

async function open(identity: string, pluginId: string, shared: boolean) {
  const module = await SQLiteESMFactory({
    locateFile: (name: string) => `/message-db/v1/${name}`,
  })
  const sqlite = SQLite.Factory(module)
  const name = `open-bot-plugin-v1-${encodeURIComponent(identity)}-${pluginId}`
  // Shared rows never enter IndexedDB. Terminating this worker clears the
  // whole mirror, even when another tab still has its own connection.
  async function persistent() {
    const vfs = new IDBBatchAtomicVFS(name)
    vfs.mxPathName = 1024
    sqlite.vfs_register(vfs, true)
    const filename = `plugin-${(await contentVersion(`${identity}:${pluginId}`)).slice(0, 16)}.sqlite3`
    return sqlite.open_v2(filename, undefined, name)
  }
  const db = shared ? await sqlite.open_v2(":memory:") : await persistent()

  // Plugin SQL is not a fixed set: every statement is prepared, run and
  // finalized — nothing is kept across calls.
  async function prepare(sql: string, params: DbValue[]) {
    const text = sqlite.str_new(db, sql)
    let stmt = 0
    try {
      const prepared = await sqlite.prepare_v2(db, sqlite.str_value(text))
      if (!prepared) throw new Error("the statement could not be prepared")
      stmt = prepared.stmt
    } finally {
      sqlite.str_finish(text)
    }
    if (params.length) sqlite.bind_collection(stmt, params as never[])
    return stmt
  }

  // Booleans are not SQLite values (they are stored as 1 and 0).
  const bindings = (params: DbValue[] = []) =>
    params.map((value) => {
      const decoded = decodeDbValue(value)
      if (!decoded.ok) throw new Error(decoded.error)
      return decoded.value
    })

  const sql: MirrorSql = {
    async run(statement, params = []) {
      const stmt = await prepare(statement, bindings(params))
      try {
        while ((await sqlite.step(stmt)) === SQLite.SQLITE_ROW);
      } finally {
        await sqlite.reset(stmt)
        await sqlite.finalize(stmt)
      }
    },
    async rows(statement, params = [], limit) {
      const stmt = await prepare(statement, bindings(params))
      const names = sqlite.column_names(stmt) as string[]
      const out: Record<string, DbValue>[] = []
      try {
        while (
          out.length < limit &&
          (await sqlite.step(stmt)) === SQLite.SQLITE_ROW
        ) {
          const row = sqlite.row(stmt) as DbValue[]
          const record: Record<string, DbValue> = {}
          for (const [index, column] of names.entries()) {
            record[column] = (row[index] ?? null) as DbValue
          }
          out.push(record)
        }
      } finally {
        await sqlite.reset(stmt)
        await sqlite.finalize(stmt)
      }
      return out
    },
  }
  mirror = new PluginDbMirror(sql)
  return mirror.init()
}

self.onmessage = async (event: MessageEvent) => {
  const { id, method, args } = event.data as {
    id: number
    method: string
    args: unknown[]
  }
  const reply = (message: Record<string, unknown>) =>
    self.postMessage({ id, ...message })
  try {
    let value: unknown
    if (method === "open") {
      value = await open(String(args[0]), String(args[1]), args[2] === true)
    } else if (!mirror) {
      throw new Error("the database was not opened")
    } else if (method === "schema") {
      await mirror.ensureSchema(args[0] as never)
      value = true
    } else if (method === "apply") {
      value = await mirror.apply(args[0] as never)
    } else if (method === "query") {
      value = await mirror.query(
        String(args[0]),
        (args[1] as DbValue[] | undefined) ?? [],
        args[2] as number,
      )
    } else {
      throw new Error(`unknown message database operation: ${method}`)
    }
    reply({ value })
  } catch (error) {
    reply({
      error: error instanceof Error ? error.message : String(error),
      code: (error as { code?: string })?.code,
    })
  }
}
