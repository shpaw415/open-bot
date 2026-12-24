import {
  contentVersion,
  type ScreenOutcomeSync,
  type SyncReply,
  type SyncRequest,
} from "../../../packages/message-sync"
import { applyMessageDelta, type ChatMessage, type StreamEvent } from "./chat-view"
import { EMPTY_PAGE_META, type MessagePage, MESSAGE_PAGE_SIZE } from "./message-page"

export interface MessageSql {
  query(sql: string, values?: (string | number | null)[]): Promise<unknown[][]>
}

// Use at most 384 parameters for the rows and only eight statement shapes
// per query in the worker's prepared statement cache. Only placeholders go
// into the SQL string, including for the short tail of a batch.
function* triples<T>(rows: T[], bind: (row: T, index: number) => [string, number | string, number | string]) {
  let start = 0
  while (start < rows.length) {
    let count = 128
    while (start + count > rows.length) count /= 2
    const values: (string | number)[] = []
    for (let i = start; i < start + count; i++) values.push(...bind(rows[i], i))
    yield { placeholders: Array(count).fill("(?,?,?)").join(","), values }
    start += count
  }
}

/** All SQL and JSON work lives in the worker, off the rendering thread. */
export class MessageDatabase {
  constructor(private sql: MessageSql) {}

  async init() {
    await this.sql.query(`CREATE TABLE IF NOT EXISTS conversations (
      session TEXT PRIMARY KEY, digest TEXT NOT NULL DEFAULT '')`)
    await this.sql.query(`CREATE TABLE IF NOT EXISTS messages (
      session TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL,
      is_user INTEGER NOT NULL, version TEXT, payload TEXT,
      PRIMARY KEY(session, id))`)
    await this.sql.query("CREATE INDEX IF NOT EXISTS message_order ON messages(session, position)")
    await this.sql.query(`CREATE TABLE IF NOT EXISTS screen_outcomes (
      session TEXT PRIMARY KEY, stamp TEXT NOT NULL, kind TEXT NOT NULL)`)
  }

  private async writeScreenOutcomeRow(
    session: string,
    outcome: ScreenOutcomeSync | null,
  ) {
    if (!outcome) {
      await this.sql.query("DELETE FROM screen_outcomes WHERE session=?", [session])
      return
    }
    await this.sql.query(
      `INSERT INTO screen_outcomes(session,stamp,kind) VALUES(?,?,?)
       ON CONFLICT(session) DO UPDATE SET stamp=excluded.stamp,kind=excluded.kind`,
      [session, outcome.stamp, outcome.kind],
    )
  }

  async screenOutcome(session: string): Promise<ScreenOutcomeSync | null> {
    const rows = await this.sql.query(
      "SELECT stamp,kind FROM screen_outcomes WHERE session=?",
      [session],
    )
    const row = rows[0]
    if (!row) return null
    const kind = row[1] === "done" ? "done" : row[1] === "later" ? "later" : null
    const stamp = typeof row[0] === "string" ? row[0] : ""
    return kind && stamp ? { stamp, kind } : null
  }

  async setScreenOutcome(
    session: string,
    outcome: ScreenOutcomeSync | null,
  ): Promise<void> {
    await this.transaction(async () => {
      await this.writeScreenOutcomeRow(session, outcome)
    })
  }

  private async transaction<T>(work: () => Promise<T>): Promise<T> {
    await this.sql.query("BEGIN IMMEDIATE")
    try {
      const value = await work()
      await this.sql.query("COMMIT")
      return value
    } catch (error) {
      await this.sql.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  async manifest(session: string, full: boolean): Promise<SyncRequest> {
    const state = await this.sql.query("SELECT digest FROM conversations WHERE session=?", [session])
    if (!full) return { digest: String(state[0]?.[0] ?? "") }
    const rows = await this.sql.query("SELECT id, is_user, version FROM messages WHERE session=? ORDER BY position", [session])
    return {
      digest: String(state[0]?.[0] ?? ""),
      orderDigest: await contentVersion(rows.map((row) => [row[0], Boolean(row[1])])),
      known: rows.filter((row) => row[2]).map((row) => [String(row[0]), String(row[2])]),
    }
  }

  async apply(session: string, reply: SyncReply) {
    if (reply.needsManifest) return
    if (reply.unchanged) {
      if (reply.screenOutcome !== undefined) {
        await this.setScreenOutcome(session, reply.screenOutcome)
      }
      return
    }
    await this.transaction(async () => {
      await this.sql.query("INSERT OR IGNORE INTO conversations(session) VALUES(?)", [session])
      if (reply.order) {
        await this.sql.query("CREATE TEMP TABLE IF NOT EXISTS incoming (id TEXT PRIMARY KEY, position INTEGER, is_user INTEGER)")
        const order = triples(reply.order, ([id, user], i) => [id, i, user ? 1 : 0])
        for (const { placeholders, values } of order) {
          await this.sql.query(`INSERT INTO incoming VALUES ${placeholders}`, values)
        }
        await this.sql.query("DELETE FROM messages WHERE session=? AND id NOT IN (SELECT id FROM incoming)", [session])
        await this.sql.query(`INSERT INTO messages(session,id,position,is_user)
          SELECT ?,id,position,is_user FROM incoming WHERE true
          ON CONFLICT(session,id) DO UPDATE SET position=excluded.position,is_user=excluded.is_user
          WHERE position != excluded.position OR is_user != excluded.is_user`, [session])
        await this.sql.query("DELETE FROM incoming")
      }
      const bodies = triples(reply.updates ?? [], row => [row.id, row.version, JSON.stringify(row.message)])
      for (const { placeholders, values } of bodies) {
        // An older backfill may refer to rows already removed by live events.
        await this.sql.query(`WITH bodies(id,version,payload) AS (VALUES ${placeholders})
          UPDATE messages AS m SET version=b.version,payload=b.payload
          FROM bodies AS b WHERE m.session=? AND m.id=b.id`, [...values, session])
      }
      if (reply.screenOutcome !== undefined) {
        await this.writeScreenOutcomeRow(session, reply.screenOutcome)
      }
      // Certify only bytes actually committed locally. In particular, a
      // missing-message batch cannot certify an edit that happened elsewhere
      // in the server transcript while the initial backfill was running.
      // Leave the digest invalid between batches, even if all rows have an
      // older version. Only the final batch needs a full transcript scan.
      let digest = ""
      if (!reply.pending) {
        const versions = await this.sql.query("SELECT id,version FROM messages WHERE session=? ORDER BY position", [session])
        if (versions.every((row) => row[1])) digest = await contentVersion(versions)
      }
      await this.sql.query("UPDATE conversations SET digest=? WHERE session=?", [digest, session])
    })
  }

  async page(session: string, limit = MESSAGE_PAGE_SIZE, before?: string): Promise<MessagePage | null> {
    const state = await this.sql.query("SELECT session FROM conversations WHERE session=?", [session])
    if (!state.length) return null
    let end = Number.MAX_SAFE_INTEGER
    if (before) {
      const cursor = await this.sql.query("SELECT position FROM messages WHERE session=? AND id=?", [session, before])
      if (!cursor.length) return null
      end = Number(cursor[0][0])
    }
    const rows = await this.sql.query("SELECT id,position,payload FROM messages WHERE session=? AND position<? ORDER BY position DESC LIMIT ?", [session, end, limit])
    // Never jump over a not-yet-backfilled hole in the conversation.
    const contiguous: unknown[][] = []
    for (const row of rows) {
      if (!row[2]) break
      contiguous.push(row)
    }
    if (!contiguous.length && rows.length) return null
    contiguous.reverse()
    const start = Number(contiguous[0]?.[1] ?? 0)
    const counts = await this.sql.query("SELECT COUNT(*),COALESCE(SUM(CASE WHEN position<? THEN is_user ELSE 0 END),0) FROM messages WHERE session=?", [start, session])
    return {
      ...EMPTY_PAGE_META,
      messages: contiguous.map((row) => JSON.parse(String(row[2])) as ChatMessage),
      total: Number(counts[0][0]),
      startUserCount: Number(counts[0][1]),
      hasMore: start > 0,
      nextBefore: start > 0 ? String(contiguous[0][0]) : null,
    }
  }

  async events(session: string, events: StreamEvent[]) {
    // Unopened threads have no snapshot yet. Their first sync fills it.
    if (!(await this.sql.query("SELECT session FROM conversations WHERE session=?", [session])).length) return
    await this.transaction(async () => {
      // Retain insertion order for new messages. A removal discards any
      // pending edits so recreation later in this batch starts at the tail.
      const changed = new Map<string, ChatMessage>()
      for (const event of events) {
        const props = event.properties as { info?: ChatMessage["info"]; part?: { messageID?: string }; messageID?: string; partID?: string } | undefined
        const id = props?.info?.id ?? props?.part?.messageID ?? props?.messageID
        if (!id) continue
        if (event.type === "message.removed") {
          changed.delete(id)
          await this.sql.query("DELETE FROM messages WHERE session=? AND id=?", [session, id])
          continue
        }
        let current = changed.get(id)
        if (!current) {
          const rows = await this.sql.query("SELECT payload FROM messages WHERE session=? AND id=?", [session, id])
          if (rows[0]?.[0]) current = JSON.parse(String(rows[0][0]))
        }
        const next = applyMessageDelta(current ? [current] : [], event)?.[0]
        if (next && next !== current) changed.set(id, next)
      }
      for (const [id, message] of changed) {
        const version = await contentVersion(message)
        await this.sql.query(`INSERT INTO messages(session,id,position,is_user,version,payload)
          VALUES(?,?,(SELECT COALESCE(MAX(position),-1)+1 FROM messages WHERE session=?),?,?,?)
          ON CONFLICT(session,id) DO UPDATE SET version=excluded.version,payload=excluded.payload,is_user=excluded.is_user`,
        [session, id, session, message.info?.role === "user" ? 1 : 0, version, JSON.stringify(message)])
      }
      await this.sql.query("UPDATE conversations SET digest='' WHERE session=?", [session])
    })
  }

  async remove(session: string) {
    await this.transaction(async () => {
      await this.sql.query("DELETE FROM messages WHERE session=?", [session])
      await this.sql.query("DELETE FROM conversations WHERE session=?", [session])
      await this.sql.query("DELETE FROM screen_outcomes WHERE session=?", [session])
    })
  }
}
