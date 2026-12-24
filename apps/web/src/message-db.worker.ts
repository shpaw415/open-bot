import SQLiteESMFactory from "wa-sqlite/dist/wa-sqlite-async.mjs"
import * as SQLite from "wa-sqlite"
import { IDBBatchAtomicVFS } from "wa-sqlite/src/examples/IDBBatchAtomicVFS.js"
import {
  contentVersion,
  type ScreenOutcomeSync,
  type SyncReply,
} from "../../../packages/message-sync"
import type { StreamEvent } from "./chat-view"
import { MessageDatabase } from "./message-db-engine"

let database: MessageDatabase
async function open(identity: string) {
  const module = await SQLiteESMFactory({
    locateFile: (name: string) => `/message-db/v1/${name}`,
  })
  const sqlite = SQLite.Factory(module)
  const name = `open-bot-messages-v1-${encodeURIComponent(identity)}`
  const vfs = new IDBBatchAtomicVFS(name)
  vfs.mxPathName = 1024
  sqlite.vfs_register(vfs, true)
  const filename = `messages-${(await contentVersion(identity)).slice(0, 16)}.sqlite3`
  const db = await sqlite.open_v2(filename, undefined, name)
  const statements = new Map<string, number>()
  database = new MessageDatabase({
    async query(sql, values = []) {
      const rows: unknown[][] = []
      let stmt = statements.get(sql)
      if (stmt === undefined) {
        const text = sqlite.str_new(db, sql)
        try {
          const prepared = await sqlite.prepare_v2(db, sqlite.str_value(text))
          if (!prepared) return rows
          stmt = prepared.stmt
          statements.set(sql, stmt)
        } finally {
          sqlite.str_finish(text)
        }
      }
      // Reuse the small fixed set of SQL statements across batches. Reset
      // after every use so read locks never survive a worker RPC.
      try {
        sqlite.bind_collection(stmt, values)
        while ((await sqlite.step(stmt)) === SQLite.SQLITE_ROW)
          rows.push(sqlite.row(stmt))
      } finally {
        try {
          await sqlite.reset(stmt)
        } finally {
          // Reset preserves bindings and can rethrow the previous step's error.
          // Release old message bodies even when the batch failed.
          for (let i = 0; i < values.length; i++) {
            if (typeof values[i] === "string") sqlite.bind_null(stmt, i + 1)
          }
        }
      }
      return rows
    },
  })
  await database.init()
}

// Asyncify permits one SQLite operation at a time. RPCs and transactions
// stay serialized even when two split panes share this worker.
let chain = Promise.resolve()
self.onmessage = ({ data }) => {
  chain = chain.then(async () => {
    const { id, method, args } = data
    try {
      let value: unknown
      switch (method) {
        case "open":
          await open(args[0])
          break
        case "page":
          value = await database.page(args[0], args[1], args[2])
          break
        case "manifest":
          value = await database.manifest(args[0], args[1])
          break
        case "apply":
          await database.apply(args[0], args[1] as SyncReply)
          break
        case "events":
          await database.events(args[0], args[1] as StreamEvent[])
          break
        case "remove":
          await database.remove(args[0])
          break
        case "screenOutcome":
          value = await database.screenOutcome(args[0])
          break
        case "setScreenOutcome":
          await database.setScreenOutcome(
            args[0],
            (args[1] ?? null) as ScreenOutcomeSync | null,
          )
          break
        default:
          throw new Error("unknown message database operation")
      }
      self.postMessage({ id, value })
    } catch (error) {
      self.postMessage({
        id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })
}
